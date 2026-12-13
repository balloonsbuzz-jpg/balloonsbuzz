// What /api/v1 does: list templates, send a template or a text to a phone number, report a message's
// status. Messages go through the same queue as the inbox (retries, delivery ticks, Inbox shows them
// labelled "API"), and the same rules: text only inside the 24-hour window, no marketing to opt-outs.
const { query, withTx } = require('../db/pool');
const { badRequest, notFound, conflict } = require('../lib/errors');
const { normalizePhone } = require('../lib/phone');
const { enqueueMessage } = require('../whatsapp/outbound.service');
const { getPrimary } = require('../whatsapp/account.service');
const render = require('../templates/render');

const bodyOf = (t) => (t.components || []).find((c) => c.type === 'BODY')?.text || '';
const buttonsOf = (t) => ((t.components || []).find((c) => c.type === 'BUTTONS')?.buttons || []).map((b) => b.text).filter(Boolean);
const mediaHeader = (t) => ['IMAGE', 'VIDEO', 'DOCUMENT'].includes((t.components || []).find((c) => c.type === 'HEADER')?.format);

/** The connected number (this build has one). `from`, if given, must be its phone number. */
async function accountFor(tenantId, from) {
  const acc = await getPrimary(tenantId);
  if (!acc) throw conflict('No WhatsApp number is connected yet', { code: 'no_number' });
  if (from && String(from).replace(/\D/g, '') !== acc.display_phone) {
    throw notFound(`No WhatsApp number "${from}". Leave "from" out to send from your number.`);
  }
  if (acc.status === 'disconnected') throw conflict(`${acc.display_name || acc.display_phone} is disconnected. Connect it again first.`, { code: 'number_disconnected' });
  return acc;
}

async function account(tenantId) {
  const { rows } = await query(
    `SELECT display_phone, display_name AS name, is_primary, status
       FROM whatsapp_accounts WHERE tenant_id = $1 ORDER BY is_primary DESC, created_at`, [tenantId]);
  const { rows: [biz] } = await query(`SELECT business_name FROM business_settings WHERE tenant_id = $1`, [tenantId]);
  return { business: biz?.business_name || null, numbers: rows.map((r) => ({ ...r, display_phone: `+${r.display_phone}` })) };
}

async function templates(tenantId, { from, all } = {}) {
  const acc = await accountFor(tenantId, from);
  const { rows } = await query(
    `SELECT name, language, category, status, components, variable_map FROM templates
      WHERE tenant_id = $1 AND whatsapp_account_id = $2 ${all ? '' : `AND status = 'approved'`}
      ORDER BY name, language`, [tenantId, acc.id]);
  return rows.map((t) => ({
    name: t.name, language: t.language, category: t.category, status: t.status,
    body: bodyOf(t),
    variables: render.placeholders(t.components).map((n) => ({ number: n, filled_from: t.variable_map?.[String(n)] || null })),
    buttons: buttonsOf(t),
    sendable_by_api: t.status === 'approved' && !mediaHeader(t),
  }));
}

/** Contact + conversation for a phone on a number, created if new (source 'api'). */
async function chatFor(c, tenantId, acc, phone, name) {
  const { rows: [contact] } = await c.query(
    `INSERT INTO contacts (tenant_id, phone, source, name) VALUES ($1,$2,'api',$3)
     ON CONFLICT (tenant_id, phone) WHERE deleted_at IS NULL
     DO UPDATE SET name = COALESCE(contacts.name, EXCLUDED.name), updated_at = now()
     RETURNING id, name, phone, opted_in`, [tenantId, phone, name || null]);
  const { rows: [conv] } = await c.query(
    `INSERT INTO conversations (tenant_id, contact_id, whatsapp_account_id) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, contact_id, whatsapp_account_id) DO UPDATE SET updated_at = now() RETURNING id`,
    [tenantId, contact.id, acc.id]);
  return { contact, conversationId: conv.id };
}

const phoneOf = (to) => {
  const phone = normalizePhone(to);
  if (!phone) throw badRequest('Invalid input', [{ field: 'to', message: 'A WhatsApp number with country code, e.g. 919876543210' }]);
  return phone;
};
const extraFor = (key, reference) => ({ via: 'api', api: { key_id: key.id, key_name: key.name, ...(reference ? { reference } : {}) } });
const result = (msg, phone, extra = {}) => ({
  id: msg.id, status: msg.status, to: phone, conversation_id: msg.conversation_id, created_at: msg.created_at, ...extra,
});

/**
 * @param {object} key req.apiKey
 * @param {object} b { to, template, language?, variables?: string[] | {"1": "..."}, name?, from?, reference? }
 */
async function sendTemplate(key, b) {
  const tenantId = key.tenantId;
  const phone = phoneOf(b.to);
  const acc = await accountFor(tenantId, b.from);
  const { rows: found } = await query(
    `SELECT * FROM templates WHERE tenant_id = $1 AND whatsapp_account_id = $2 AND name = $3 ${b.language ? 'AND language = $4' : ''}
      ORDER BY (status = 'approved') DESC, (language = 'en') DESC, language`,
    [tenantId, acc.id, b.template, ...(b.language ? [b.language] : [])]);
  const tpl = found[0];
  if (!tpl) throw notFound(`No template "${b.template}"${b.language ? ` in language "${b.language}"` : ''} on ${acc.display_name || acc.display_phone}. GET /api/v1/templates lists them.`);
  if (tpl.status !== 'approved') throw conflict(`Template "${tpl.name}" is ${tpl.status}, not approved by Meta yet`, { code: 'template_not_approved' });
  if (mediaHeader(tpl)) throw badRequest(`Template "${tpl.name}" has a photo/video/document header, which the API can't send yet`);

  return withTx(async (c) => {
    const { contact, conversationId } = await chatFor(c, tenantId, acc, phone, b.name);
    if (tpl.category === 'MARKETING' && contact.opted_in === false) {
      throw conflict('This customer asked not to get marketing messages (they replied STOP)', { code: 'opted_out' });
    }
    const nums = render.placeholders(tpl.components);
    let statics = {};
    let tplForBuild = tpl;
    if (b.variables != null) {
      // Given values: a list in order ({{1}}, {{2}}…) or an object by number.
      statics = Array.isArray(b.variables)
        ? Object.fromEntries(nums.map((n, i) => [String(n), b.variables[i]]))
        : Object.fromEntries(Object.entries(b.variables).map(([k, v]) => [String(k).replace(/\D/g, ''), v]));
      const given = nums.filter((n) => statics[String(n)] != null && String(statics[String(n)]).trim() !== '');
      if (given.length !== nums.length || (Array.isArray(b.variables) && b.variables.length > nums.length)) {
        throw badRequest(`Template "${tpl.name}" needs ${nums.length} variable(s): ${nums.map((n) => `{{${n}}}`).join(', ') || 'none'}`,
          [{ field: 'variables', message: `Send ${nums.length} value(s) in order` }]);
      }
      tplForBuild = { ...tpl, variable_map: Object.fromEntries(nums.map((n) => [String(n), 'static'])) };
    }
    // Not given: filled the way the template is set up in Templates (customer name, business name…).
    const { rows: [biz] } = await c.query(`SELECT business_name, upi_vpa FROM business_settings WHERE tenant_id = $1`, [tenantId]);
    const vals = render.values({ contact: { name: contact.name, phone: contact.phone }, business: biz || {} });
    const { content, missing } = render.buildContent(tplForBuild, vals, statics);
    if (missing.length) {
      throw badRequest(`Template "${tpl.name}" needs values for ${missing.join(', ')}: send them in "variables"`,
        [{ field: 'variables', message: `Needed: ${missing.join(', ')}` }]);
    }
    const preview = render.preview(tplForBuild, vals, statics);
    const msg = await enqueueMessage({
      tenantId, conversationId, type: 'template', senderType: 'system',
      content: { ...content, preview_text: preview }, extra: extraFor(key, b.reference),
    }, c);
    return result(msg, phone, { template: tpl.name, language: tpl.language, preview });
  });
}

/** Text: only while the customer's 24-hour window is open (they messaged in the last 24 hours). */
async function sendText(key, b) {
  const tenantId = key.tenantId;
  const phone = phoneOf(b.to);
  const acc = await accountFor(tenantId, b.from);
  const { rows: [cv] } = await query(
    `SELECT cv.id FROM conversations cv JOIN contacts ct ON ct.id = cv.contact_id
      WHERE cv.tenant_id = $1 AND cv.whatsapp_account_id = $2 AND ct.phone = $3 AND ct.deleted_at IS NULL`, [tenantId, acc.id, phone]);
  if (!cv) {
    throw conflict('This customer has not messaged you, so WhatsApp only allows a template. Use POST /api/v1/messages/template.', { code: 'outside_24h_window' });
  }
  const msg = await enqueueMessage({ tenantId, conversationId: cv.id, type: 'text', senderType: 'system', content: { text: b.text }, extra: extraFor(key, b.reference) });
  return result(msg, phone);
}

async function status(tenantId, id) {
  const { rows: [m] } = await query(
    `SELECT m.id, m.status, m.message_type, m.body, m.error_code, m.error_message, m.created_at, m.sent_at, m.delivered_at, m.read_at,
            m.payload->'api'->>'reference' AS reference, ct.phone, m.conversation_id
       FROM messages m JOIN contacts ct ON ct.id = m.contact_id
      WHERE m.id = $1 AND m.tenant_id = $2 AND m.direction = 'outbound'`, [id, tenantId]);
  if (!m) throw notFound('Message not found');
  return {
    id: m.id, to: m.phone, type: m.message_type, status: m.status, text: m.body, reference: m.reference,
    error: m.error_code || m.error_message ? { code: m.error_code, message: m.error_message } : null,
    created_at: m.created_at, sent_at: m.sent_at, delivered_at: m.delivered_at, read_at: m.read_at, conversation_id: m.conversation_id,
  };
}

module.exports = { account, templates, sendTemplate, sendText, status };
