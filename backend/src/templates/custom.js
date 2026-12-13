// Templates written in the app (Templates → New template) and deleting templates. A new template is
// sent to Meta for approval (usually minutes, sometimes a day); deleting removes it at Meta too.
const { query } = require('../db/pool');
const { badRequest, notFound, conflict } = require('../lib/errors');
const graph = require('../whatsapp/graph');
const { getForSending } = require('../whatsapp/account.service');
const { placeholders, VARIABLE_KEYS } = require('./render');

const META_STATUS = { APPROVED: 'approved', PENDING: 'pending', REJECTED: 'rejected', PAUSED: 'paused', DISABLED: 'disabled', IN_APPEAL: 'pending' };

/** The number whose WhatsApp Business Account holds the template: the given one, or the main number. */
async function accountFor(tenantId, accountId = null) {
  const { rows: [a] } = await query(
    `SELECT id FROM whatsapp_accounts WHERE tenant_id = $1 AND (($2::uuid IS NOT NULL AND id = $2) OR ($2::uuid IS NULL AND is_primary))`,
    [tenantId, accountId]);
  if (!a) throw accountId ? notFound('WhatsApp number not found') : conflict('Connect your WhatsApp number first (Connect number page), then try again.');
  const acc = await getForSending(a.id);
  if (!acc || acc.status === 'disconnected' || !acc.token || !acc.waba_id) {
    throw conflict('Connect your WhatsApp number first (Connect number page), then try again.');
  }
  return acc;
}

/** Meta's refusal as a readable 400 (a Meta 401 must not look like the user's session ending). */
async function meta(fn) {
  try { return await fn(); } catch (err) {
    if (err instanceof graph.GraphError && err.status && err.status < 500) {
      throw badRequest(`Meta did not accept it: ${err.message}`);
    }
    throw err;
  }
}

/**
 * @param {object} t { name, category, language, header?, body, footer?, buttons?: string[], examples: string[],
 *                    variable_map?: {"1": "contact.first_name"}, purpose? }
 */
function check(t) {
  const fail = (field, message) => { throw badRequest('Invalid input', [{ field, message }]); };
  if (!/^[a-z0-9_]{1,100}$/.test(t.name)) fail('name', 'Small letters, numbers and _ only, e.g. diwali_offer_2026');
  const nums = placeholders([{ type: 'BODY', text: t.body }]);
  if (nums.some((n, i) => n !== i + 1)) fail('body', 'Number the blanks {{1}}, {{2}}, {{3}}… in order, without gaps');
  if (/^\s*\{\{\s*\d+\s*\}\}/.test(t.body) || /\{\{\s*\d+\s*\}\}[\s.!?]*$/.test(t.body)) fail('body', 'Meta does not allow the message to start or end with a {{n}} blank');
  if ((t.examples || []).length < nums.length || (t.examples || []).slice(0, nums.length).some((e) => !String(e).trim())) {
    fail('examples', 'Give an example for every {{n}} (Meta reviews the message with them)');
  }
  if (/\{\{/.test(t.header || '') || /\{\{/.test(t.footer || '')) fail('header', 'Blanks ({{n}}) only in the message text');
  const labels = (t.buttons || []).map((b) => b.trim().toLowerCase());
  if (new Set(labels).size !== labels.length) fail('buttons', 'Each button needs a different label');
  for (const [n, key] of Object.entries(t.variable_map || {})) {
    if (!nums.includes(Number(n))) fail('variable_map', `{{${n}}} is not in the message`);
    if (!VARIABLE_KEYS.has(key)) fail('variable_map', `Unknown field "${key}"`);
  }
  return nums;
}

async function create(tenantId, t, accountId = null) {
  const nums = check(t);
  const acc = await accountFor(tenantId, accountId);
  const { rows: [dup] } = await query(
    `SELECT status FROM templates WHERE whatsapp_account_id = $1 AND name = $2 AND language = $3`, [acc.id, t.name, t.language]);
  if (dup && dup.status !== 'disabled') throw conflict(`There is already a template "${t.name}" in this language. Choose another name.`);

  const buttons = (t.buttons || []).filter((b) => b.trim());
  const components = [
    ...(t.header ? [{ type: 'HEADER', format: 'TEXT', text: t.header }] : []),
    { type: 'BODY', text: t.body },
    ...(t.footer ? [{ type: 'FOOTER', text: t.footer }] : []),
    ...(buttons.length ? [{ type: 'BUTTONS', buttons: buttons.map((text) => ({ type: 'QUICK_REPLY', text: text.trim() })) }] : []),
  ];
  const toMeta = components.map((c) => (c.type === 'BODY' && nums.length ? { ...c, example: { body_text: [t.examples.slice(0, nums.length).map(String)] } } : c));
  const res = await meta(() => graph.post(`${acc.waba_id}/message_templates`, {
    name: t.name, language: t.language, category: t.category, components: toMeta,
  }, { token: acc.token }));
  const status = META_STATUS[res?.status] || 'pending';
  const category = ['MARKETING', 'UTILITY'].includes(res?.category) ? res.category : t.category;   // Meta may move it
  const map = t.variable_map && Object.keys(t.variable_map).length ? t.variable_map : {};
  const { rows: [row] } = await query(
    `INSERT INTO templates (tenant_id, whatsapp_account_id, name, language, category, status, components, meta_template_id, purpose, variable_map, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
     ON CONFLICT (whatsapp_account_id, name, language) DO UPDATE SET category = EXCLUDED.category, status = EXCLUDED.status,
       components = EXCLUDED.components, meta_template_id = EXCLUDED.meta_template_id, purpose = EXCLUDED.purpose,
       variable_map = EXCLUDED.variable_map, rejected_reason = NULL, last_synced_at = now()
     RETURNING *`,
    [tenantId, acc.id, t.name, t.language, category, status, JSON.stringify(components), res?.id || null, t.purpose || null, JSON.stringify(map)]);
  return { ...row, placeholders: placeholders(row.components) };
}

/**
 * Deletes a template at Meta and here. One still named by a broadcast is kept (switched off) so the
 * broadcast's history stays readable. @returns {{ template, kept: boolean }}
 */
async function remove(tenantId, id) {
  const { rows: [t] } = await query(`SELECT * FROM templates WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  if (!t) throw notFound('Template not found');
  const { rows: [{ n }] } = await query(
    `SELECT count(*)::int AS n FROM broadcasts WHERE template_id = $1 AND status IN ('scheduled','running','paused') AND deleted_at IS NULL`, [id]);
  if (n) throw conflict('A broadcast that is scheduled or sending uses this template. Cancel it first.');
  if (t.meta_template_id || t.status !== 'draft') {
    const acc = await accountFor(tenantId, t.whatsapp_account_id);
    try {
      // With the id only this language is deleted; without it Meta deletes every language of the name.
      await meta(() => graph.del(`${acc.waba_id}/message_templates`, {
        token: acc.token, query: { name: t.name, ...(t.meta_template_id ? { hsm_id: t.meta_template_id } : {}) },
      }));
    } catch (err) {
      if (!/does not exist|not found|no template/i.test(err.message)) throw err;   // already gone at Meta
    }
  }
  const { rows: [{ used }] } = await query(`SELECT count(*)::int AS used FROM broadcasts WHERE template_id = $1`, [id]);
  if (used) {
    await query(`UPDATE templates SET status = 'disabled', purpose = NULL, last_synced_at = now() WHERE id = $1`, [id]);
    return { template: t, kept: true };
  }
  await query(`DELETE FROM templates WHERE id = $1`, [id]);
  return { template: t, kept: false };
}

module.exports = { create, remove, check };
