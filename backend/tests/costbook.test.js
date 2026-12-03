// Cost book: rate card from notebook pages, and pricing a photo the customer sends (mock AI).
const { pool, signedIn } = require('./helpers');
const { startMockLlm, say, call, toolResult } = require('./mock-llm');
const costbook = require('../src/costbook/costbook.service');
const bus = require('../src/realtime/bus');

let llm; let owner; let agent; let tenantId;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const TINY_JPEG = `data:image/jpeg;base64,${Buffer.from('fake-jpeg-bytes-for-tests').toString('base64')}`;

// Two notebook pages, like D001 and D038.
const PAGES = [
  { ref: 'T001', title: 'Pink and gold', store_total: 2052, customer_total: 4135, final_min: 2500, final_max: 2500, items: [
    { name: 'Chrome gold', kind: 'chrome_balloon', qty: 50, store_total: 90, customer_total: 350 },
    { name: 'Pastel pink', kind: 'balloon', qty: 100, store_total: 70, customer_total: 500 },
    { name: 'Curtain', kind: 'curtain', qty: 2, store_total: 70, customer_total: 198 },
    { name: 'Transport', kind: 'transport', qty: null, store_total: 300, customer_total: 300 },
    { name: 'Boys', kind: 'labour', qty: null, store_total: 1100, customer_total: 2000 },
  ] },
  { ref: 'T038', title: 'Elephant first birthday', store_total: 5550, customer_total: 9680, final_min: 9500, final_max: 10000, items: [
    { name: 'N frames', kind: 'frame', qty: 2, store_total: 200, customer_total: 300 },
    { name: 'Flex', kind: 'flex', qty: 2, store_total: 1600, customer_total: 2000 },
    { name: 'Balloons', kind: 'balloon', qty: 300, store_total: 390, customer_total: 900 },
    { name: 'Cutouts', kind: 'cutout', qty: 2, store_total: 2000, customer_total: 3000 },
    { name: 'Neon', kind: 'neon_sign', qty: 1, store_total: 150, customer_total: 250 },
    { name: 'Transport', kind: 'transport', qty: null, store_total: null, customer_total: 200 },
    { name: 'Boys', kind: 'labour', qty: null, store_total: null, customer_total: 1500 },
  ] },
];

beforeAll(async () => {
  llm = await startMockLlm(Number(process.env.LLM_MOCK_PORT));
  owner = await signedIn('owner');
  agent = await signedIn('agent');
  ({ id: tenantId } = await one(`SELECT id FROM tenants WHERE slug = 'balloonsbuzz'`));
  await pool.query(
    `UPDATE ai_agent_config SET is_enabled = true, provider = 'deepseek', base_url = $1, model = 'mock-model', fallback_model = NULL,
            response_delay_min_ms = 0, response_delay_max_ms = 0`, [`http://127.0.0.1:${process.env.LLM_MOCK_PORT}`]);
  await pool.query(`UPDATE ai_tools SET is_enabled = true WHERE name = 'estimate_from_photo'`);
  for (const p of PAGES) {
    await costbook.upsertRead(tenantId, { ref: p.ref, read: p, features: { counts: {} }, photo: Buffer.from('photo'), photoMime: 'image/jpeg' });
  }
  await costbook.recomputeRates(tenantId);
});

afterAll(async () => {
  await pool.query(`UPDATE ai_agent_config SET is_enabled = false, base_url = NULL`);
  await pool.query(`DELETE FROM cost_records WHERE tenant_id = $1`, [tenantId]);
  await pool.query(`DELETE FROM cost_rates WHERE tenant_id = $1`, [tenantId]);
  await bus.stop(); await llm.close(); await pool.end();
});

beforeEach(async () => { llm.reset(); await owner.post('/api/agent/sandbox/reset', {}); });

describe('rate card', () => {
  test('per-piece and per-job rates are the medians of the pages', async () => {
    const rates = Object.fromEntries((await costbook.rates(tenantId)).map((r) => [r.kind, r]));
    expect(Number(rates.balloon.customer_unit)).toBe(4);            // median of 5.00 and 3.00
    expect(Number(rates.balloon.store_unit)).toBe(1);               // median of 0.70 and 1.30
    expect(Number(rates.cutout.customer_unit)).toBe(1500);
    expect(Number(rates.labour.customer_unit)).toBe(1750);          // per decoration
    expect(rates.balloon.samples).toBe(2);
  });

  test('the team can correct a page and set a rate by hand; agents cannot see costs', async () => {
    const { body } = await owner.get('/api/cost-book');
    expect(body.records.map((r) => r.ref)).toEqual(['T001', 'T038']);
    expect(body.records[0]).not.toHaveProperty('photo');            // images only through their own address
    const img = await owner.get(`/api/cost-book/${body.records[0].id}/photo`);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toMatch(/image\/jpeg/);

    const t038 = body.records.find((r) => r.ref === 'T038');
    const items = t038.items.map((it) => (it.kind === 'cutout' ? { ...it, customer_total: 3200 } : it));
    const patched = await owner.patch(`/api/cost-book/${t038.id}`, { items, status: 'checked' });
    expect(patched.status).toBe(200);
    expect(patched.body.record.status).toBe('checked');
    expect(Number(patched.body.rates.find((r) => r.kind === 'cutout').customer_unit)).toBe(1600);

    const manual = await owner.put('/api/cost-book/rates/neon_sign', { store_unit: 160, customer_unit: 300 });
    expect(manual.body.rates.find((r) => r.kind === 'neon_sign')).toMatchObject({ is_manual: true });
    await costbook.recomputeRates(tenantId);
    expect(Number((await costbook.rates(tenantId)).find((r) => r.kind === 'neon_sign').customer_unit)).toBe(300);   // kept
    await owner.put('/api/cost-book/rates/neon_sign', { reset: true });

    expect((await agent.get('/api/cost-book')).status).toBe(403);
    expect((await owner.patch(`/api/cost-book/${t038.id}`, { items: [{ name: 'x', kind: 'rocket', qty: 1, store_total: 1, customer_total: 1 }] })).status).toBe(400);
    await owner.patch(`/api/cost-book/${t038.id}`, { items: PAGES[1].items, status: 'ai_read' });
  });

  test('estimate: customer price from the rate card, floor = cost + margin, close past decorations', () => {
    const rates = [
      { kind: 'balloon', store_unit: 1, customer_unit: 4 }, { kind: 'cutout', store_unit: 1000, customer_unit: 1500 },
      { kind: 'transport', store_unit: 300, customer_unit: 250 }, { kind: 'labour', store_unit: 1100, customer_unit: 1750 },
    ];
    const e = costbook.estimate({ counts: { balloon: 300, cutout: 2, neon_sign: 1 } }, rates, [], 25);
    expect(e.customer).toBe(6200);                                  // 1200 + 3000 + 250 + 1750
    expect([e.low, e.high]).toEqual([5500, 6900]);                  // -10% / +10%, in hundreds
    expect(e.store).toBe(3700);
    expect(e.floor).toBe(4650);                                     // 3700 x 1.25, up to ₹50
    expect(e.missing).toEqual(['neon_sign']);                       // no rate yet: left out, reported
  });
});

describe('a customer sends a photo', () => {
  const visionReply = say(JSON.stringify({ is_decoration: true, theme: 'Elephant', description: 'Pastel arch with cut-outs',
    counts: { balloon: 280, frame: 2, flex: 2, cutout: 2, neon_sign: 1, rocket: 3 } }));

  test('the bot gives an approximate range; cost and lowest price stay out of the reply; discounts stop at the floor', async () => {
    llm.script(say('Lovely design! 😍'));
    await owner.post('/api/agent/sandbox/messages', { image: { data_url: TINY_JPEG }, text: 'how much for this?' });
    llm.reset();
    llm.script(call('estimate_from_photo', {}), visionReply,
      (b) => { const r = toolResult(b, 'estimate_from_photo'); return say(`Approx ₹${r.approx_range[0].toLocaleString('en-IN')}–₹${r.approx_range[1].toLocaleString('en-IN')} for a setup like this 🎈 The team confirms the final amount.`); });
    const res = await owner.post('/api/agent/sandbox/messages', { text: 'price?' });
    expect(res.status).toBe(200);
    expect(res.body.result.outcome).toBe('replied');

    // the vision request carried the photo
    const visionReq = llm.requests[1].body;
    expect(visionReq.messages[0].content[1].image_url.url).toBe(TINY_JPEG);
    const r = toolResult(llm.requests[2].body, 'estimate_from_photo');
    expect(r.approx_range[0]).toBeLessThan(r.approx_range[1]);
    expect(JSON.stringify(r)).not.toMatch(/store|floor|cost/i);
    expect(r.seen.join(' ')).toMatch(/280 × Balloons/);
    expect(r.seen.join(' ')).not.toMatch(/rocket/);

    const q = await one(`SELECT q.*, p.key FROM quotes q JOIN packages p ON p.id = q.package_id JOIN conversations cv ON cv.id = q.conversation_id
                          WHERE cv.is_sandbox ORDER BY q.created_at DESC LIMIT 1`);
    expect(q.key).toBe('photo_estimate');
    expect(Number(q.list_price)).toBe(r.approx_range[1]);
    expect(Number(q.floor_price)).toBeLessThan(Number(q.list_price));
    const ev = await one(`SELECT metadata FROM quote_events WHERE quote_id = $1 AND event_type = 'issued'`, [q.id]);
    expect(Number(q.floor_price)).toBe(Math.min(ev.metadata.floor, r.approx_range[1]));
    expect(ev.metadata.store_cost).toBeGreaterThan(0);

    // Asking again for the same photo re-uses the answer (no second AI look).
    llm.reset();
    llm.script(call('estimate_from_photo', {}), say('Same as before 🎈'));
    await owner.post('/api/agent/sandbox/messages', { text: 'again?' });
    expect(llm.requests).toHaveLength(2);
    expect(toolResult(llm.requests[1].body, 'estimate_from_photo').quote_id).toBe(q.id);

    // A far-too-low offer never goes under the floor.
    llm.reset();
    llm.script(call('check_negotiation_limit', { requested_price: 100 }), (b) => say(`Best I can do is ₹${toolResult(b, 'check_negotiation_limit').price}`));
    await owner.post('/api/agent/sandbox/messages', { text: 'can you do 100 rupees?' });
    const after = await one(`SELECT final_price, floor_price FROM quotes WHERE id = $1`, [q.id]);
    expect(Number(after.final_price)).toBeGreaterThanOrEqual(Number(after.floor_price));
  });

  test('no photo in the chat, or a photo that is not a decoration', async () => {
    llm.script(call('estimate_from_photo', {}), say('Please send the photo 📷'));
    await owner.post('/api/agent/sandbox/messages', { text: 'how much for the one I saw?' });
    expect(toolResult(llm.requests[1].body, 'estimate_from_photo').error).toMatch(/has not sent a photo/);

    llm.reset();
    llm.script(say('Nice photo!'));
    await owner.post('/api/agent/sandbox/messages', { image: { data_url: TINY_JPEG } });
    llm.reset();
    llm.script(call('estimate_from_photo', {}), say('{"is_decoration": false, "counts": {}}'), say('What would you like? 😊'));
    await owner.post('/api/agent/sandbox/messages', { text: 'price?' });
    expect(toolResult(llm.requests[2].body, 'estimate_from_photo')).toMatchObject({ not_a_decoration: true });
  });

  test('the test chat shows the photo the tester sent', async () => {
    llm.script(say('Nice!'));
    const res = await owner.post('/api/agent/sandbox/messages', { image: { data_url: TINY_JPEG } });
    const photo = res.body.messages.find((m) => m.message_type === 'image' && m.direction === 'inbound');
    expect(photo.media_id).toBeTruthy();
    const img = await owner.get(`/api/media/${photo.media_id}`);
    expect(img.status).toBe(200);
    expect(img.body.toString()).toBe('fake-jpeg-bytes-for-tests');
    expect((await owner.post('/api/agent/sandbox/messages', { image: { data_url: 'data:text/html;base64,PGgxPg==' } })).status).toBe(400);
  });
});
