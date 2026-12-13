// Public API (/api/v1): API keys from Settings, sending templates and texts, message status,
// and the rules (24-hour window, opt-outs, approved templates only, revoked keys).
const { app, pool, request, signedIn } = require('./helpers');
const { startMockGraph } = require('./mock-graph');
const { postWebhook, inboundText, ensureAccount } = require('./wa-helpers');
const { createWorker } = require('../src/queue/worker-loop');
const handlers = require('../src/queue/handlers');
const bus = require('../src/realtime/bus');

let mock; let owner; let agent; let worker; let tenantId; let accountId; let secret;
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const drain = () => worker.drain({ timeoutMs: 30_000 });
const v1 = (method, path, body, key = secret) => {
  const r = request(app)[method](`/api/v1${path}`);
  if (key) r.set('Authorization', `Bearer ${key}`);
  return body ? r.send(body) : r;
};
const body = (text) => [{ type: 'BODY', text }];

beforeAll(async () => {
  mock = await startMockGraph(Number(process.env.GRAPH_MOCK_PORT));
  owner = await signedIn('owner');
  agent = await signedIn('agent');
  ({ id: tenantId } = await one(`SELECT id FROM tenants WHERE slug = 'balloonsbuzz'`));
  await ensureAccount(owner);
  ({ id: accountId } = await one(`SELECT id FROM whatsapp_accounts WHERE tenant_id = $1 AND is_primary`, [tenantId]));
  const add = (name, category, status, components, map = {}) => pool.query(
    `INSERT INTO templates (tenant_id, whatsapp_account_id, name, language, category, status, components, variable_map)
     VALUES ($1,$2,$3,'en',$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [tenantId, accountId, name, category, status, JSON.stringify(components), JSON.stringify(map)]);
  await add('api_order_update', 'UTILITY', 'approved', [...body('Hi {{1}}, your order {{2}} is ready.'), { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thanks' }] }]);
  await add('api_hello', 'UTILITY', 'approved', body('Hello {{1}}, thanks for contacting {{2}}!'), { 1: 'contact.first_name', 2: 'business.name' });
  await add('api_offer', 'MARKETING', 'approved', body('Big sale this week!'));
  await add('api_waiting', 'UTILITY', 'pending', body('Not approved yet'));
  worker = createWorker({ handlers, concurrency: 4, pollMs: 50 });
});
afterAll(async () => { await bus.stop(); await mock.close(); await pool.end(); });
beforeEach(() => mock.reset());

describe('API keys (Settings → API)', () => {
  test('owners create, list and revoke keys; the key is shown once and only its hash is kept; agents cannot', async () => {
    expect((await agent.post('/api/settings/api-keys', { name: 'Website' })).status).toBe(403);
    expect((await owner.post('/api/settings/api-keys', { name: '' })).status).toBe(400);
    const made = await owner.post('/api/settings/api-keys', { name: 'Website' });
    expect(made.status).toBe(201);
    secret = made.body.secret;
    expect(secret).toMatch(/^bbk_[A-Za-z0-9_-]{40}$/);
    expect(made.body.key).toMatchObject({ name: 'Website', key_prefix: secret.slice(0, 10) });
    const row = await one(`SELECT key_hash FROM api_keys WHERE id = $1`, [made.body.key.id]);
    expect(row.key_hash).not.toContain(secret.slice(4));
    const list = (await owner.get('/api/settings/api-keys')).body.keys;
    expect(list.find((k) => k.id === made.body.key.id)).toMatchObject({ name: 'Website', revoked_at: null, created_by_name: expect.any(String) });
    expect(JSON.stringify(list)).not.toContain(secret);
    expect(await one(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'api_key.create' AND entity_id = $1`, [made.body.key.id])).toEqual({ n: 1 });
  });

  test('requests need a valid key (Bearer or X-API-Key) and no dashboard cookie or CSRF header', async () => {
    expect((await v1('get', '/account', null, null)).status).toBe(401);
    expect((await v1('get', '/account', null, 'bbk_not-a-real-key')).status).toBe(401);
    const ok = await v1('get', '/account');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ key: 'Website', numbers: [expect.objectContaining({ display_phone: '+919392534625', is_primary: true })] });
    expect((await request(app).get('/api/v1/account').set('X-API-Key', secret)).status).toBe(200);
    expect((await v1('get', '/nothing-here')).status).toBe(404);
    expect(await one(`SELECT last_used_at IS NOT NULL AS used FROM api_keys WHERE key_prefix = $1`, [secret.slice(0, 10)])).toEqual({ used: true });
  });
});

describe('sending', () => {
  test('templates: lists approved ones with their variables', async () => {
    const r = await v1('get', '/templates');
    expect(r.status).toBe(200);
    const names = r.body.templates.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['api_order_update', 'api_hello', 'api_offer']));
    expect(names).not.toContain('api_waiting');
    expect(r.body.templates.find((t) => t.name === 'api_order_update')).toMatchObject({
      body: 'Hi {{1}}, your order {{2}} is ready.', variables: [{ number: 1, filled_from: null }, { number: 2, filled_from: null }], buttons: ['Thanks'], sendable_by_api: true,
    });
    expect((await v1('get', '/templates?all=true')).body.templates.map((t) => t.name)).toContain('api_waiting');
  });

  test('a template to a new number: contact and chat are created, it goes to Meta, the inbox shows it as API, status follows', async () => {
    const r = await v1('post', '/messages/template', { to: '+91 98480 11223', template: 'api_order_update', variables: ['Ravi', 'BB-2041'], name: 'Ravi Kumar', reference: 'order-2041' });
    expect(r.status).toBe(202);
    expect(r.body.message).toMatchObject({ status: 'queued', to: '919848011223', template: 'api_order_update', preview: 'Hi Ravi, your order BB-2041 is ready.' });
    await drain();
    const toMeta = mock.requests.find((q) => q.body?.template?.name === 'api_order_update');
    expect(toMeta.body).toMatchObject({ to: '919848011223', template: { language: { code: 'en' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ravi' }, { type: 'text', text: 'BB-2041' }] }] } });
    expect(await one(`SELECT name, source FROM contacts WHERE phone = '919848011223'`)).toEqual({ name: 'Ravi Kumar', source: 'api' });
    const st = await v1('get', `/messages/${r.body.message.id}`);
    expect(st.body.message).toMatchObject({ id: r.body.message.id, status: 'sent', to: '919848011223', type: 'template', reference: 'order-2041', error: null, text: 'Hi Ravi, your order BB-2041 is ready.' });
    const inbox = (await owner.get(`/api/conversations/${r.body.message.conversation_id}/messages`)).body.messages.at(-1);
    expect(inbox.payload).toEqual({ send_type: 'template', options: ['Thanks'], via: 'api' });
    expect(inbox.sender_type).toBe('system');
  });

  test('variables can be left out when the template is set up to fill them; an object by number also works', async () => {
    const a = await v1('post', '/messages/template', { to: '919848011224', template: 'api_hello', name: 'Meena Rao' });
    expect(a.status).toBe(202);
    expect(a.body.message.preview).toBe('Hello Meena, thanks for contacting BalloonsBuzz!');
    const b = await v1('post', '/messages/template', { to: '919848011225', template: 'api_order_update', variables: { 1: 'Sam', '{{2}}': 'BB-9' } });
    expect(b.body.message.preview).toBe('Hi Sam, your order BB-9 is ready.');
  });

  test('refusals: wrong variable count, unknown or unapproved template, bad number, opted-out customer for marketing', async () => {
    const few = await v1('post', '/messages/template', { to: '919848011226', template: 'api_order_update', variables: ['only one'] });
    expect(few.status).toBe(400);
    expect(few.body.error).toBe('Template "api_order_update" needs 2 variable(s): {{1}}, {{2}}');
    expect((await v1('post', '/messages/template', { to: '919848011226', template: 'api_order_update' })).status).toBe(400);   // nothing to fill them from
    expect((await v1('post', '/messages/template', { to: '919848011226', template: 'no_such' })).status).toBe(404);
    const pending = await v1('post', '/messages/template', { to: '919848011226', template: 'api_waiting' });
    expect(pending).toMatchObject({ status: 409, body: { details: { code: 'template_not_approved' } } });
    expect((await v1('post', '/messages/template', { to: '12', template: 'api_offer' })).status).toBe(400);
    expect((await v1('post', '/messages/template', { to: '919848011226', template: 'api_offer', extra: 1 })).status).toBe(400);
    expect(await one(`SELECT count(*)::int AS n FROM contacts WHERE phone = '919848011226'`)).toEqual({ n: 0 });   // nothing half-made

    await pool.query(`UPDATE contacts SET opted_in = false, opted_out_at = now() WHERE phone = '919848011224'`);
    const out = await v1('post', '/messages/template', { to: '919848011224', template: 'api_offer' });
    expect(out).toMatchObject({ status: 409, body: { details: { code: 'opted_out' } } });
    expect((await v1('post', '/messages/template', { to: '919848011224', template: 'api_order_update', variables: ['Meena', 'BB-1'] })).status).toBe(202);   // utility still goes
  });

  test('text: only inside the 24-hour window', async () => {
    expect((await v1('post', '/messages/text', { to: '919848011299', text: 'Hi' })))
      .toMatchObject({ status: 409, body: { details: { code: 'outside_24h_window' } } });
    expect((await v1('post', '/messages/text', { to: '919848011223', text: 'Hi' })).status).toBe(409);   // got a template, never replied
    await postWebhook(inboundText(`wamid.API${Date.now()}`, 'Thanks!', '919848011223', 'Ravi Kumar'));
    await drain();
    const r = await v1('post', '/messages/text', { to: '919848011223', text: 'Your decorator is on the way 🎈' });
    expect(r.status).toBe(202);
    await drain();
    expect(mock.requests.find((q) => q.body?.type === 'text' && q.body.to === '919848011223').body.text.body).toBe('Your decorator is on the way 🎈');
    expect((await v1('get', '/messages/00000000-0000-0000-0000-000000000000')).status).toBe(404);
  });

  test('a revoked key stops working at once', async () => {
    const { id } = await one(`SELECT id FROM api_keys WHERE key_prefix = $1`, [secret.slice(0, 10)]);
    expect((await agent.del(`/api/settings/api-keys/${id}`)).status).toBe(403);
    expect((await owner.del(`/api/settings/api-keys/${id}`)).status).toBe(200);
    expect((await owner.del(`/api/settings/api-keys/${id}`)).status).toBe(404);
    expect((await v1('get', '/templates')).status).toBe(401);
  });
});
