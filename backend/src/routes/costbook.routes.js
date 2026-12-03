// Cost book (Pricing & Rules -> Cost book): past decorations with their costing, and the rate card.
// Internal numbers (costs, margins): only people who can change pricing, not every staff member.
const express = require('express');
const { z } = require('zod');
const { ah, parse } = require('../lib/errors');
const { requirePermission } = require('../middleware/auth');
const audit = require('../services/audit.service');
const costbook = require('../costbook/costbook.service');
const { KINDS } = require('../costbook/kinds');

const router = express.Router();
const read = requirePermission('pricing:write');
const write = requirePermission('pricing:write');
const money = z.number().min(0).max(10_000_000).nullable();

router.get('/', read, ah(async (req, res) => {
  res.json({ records: await costbook.list(req.user.tenantId), rates: await costbook.rates(req.user.tenantId), kinds: KINDS });
}));

router.get('/:id/:which', read, ah(async (req, res) => {
  const which = parse(z.enum(['photo', 'sheet']), req.params.which);
  const img = await costbook.image(req.user.tenantId, parse(z.string().uuid(), req.params.id), which);
  res.set({ 'Content-Type': img.mime || 'image/jpeg', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
  res.end(img.data);
}));

const item = z.object({
  name: z.string().trim().min(1).max(120), kind: z.string().min(2).max(40),
  qty: z.number().min(0).max(100_000).nullable(), store_total: money, customer_total: money,
}).strict();

router.patch('/:id', write, ah(async (req, res) => {
  const id = parse(z.string().uuid(), req.params.id);
  const b = parse(z.object({
    title: z.string().trim().max(120).nullable().optional(),
    event_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    items: z.array(item).max(80).optional(),
    store_total: money.optional(), customer_total: money.optional(), final_min: money.optional(), final_max: money.optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    status: z.enum(['ai_read', 'checked', 'excluded']).optional(),
  }).strict(), req.body);
  const record = await costbook.update(req.user.tenantId, id, b, req.user.id);
  await audit.fromReq(req, { action: 'cost_record.update', entityType: 'cost_record', entityId: id, after: { ...b, items: b.items ? b.items.length : undefined } });
  res.json({ record, rates: await costbook.rates(req.user.tenantId) });
}));

router.put('/rates/:kind', write, ah(async (req, res) => {
  const kind = parse(z.string().regex(/^[a-z_]{2,40}$/), req.params.kind);
  const b = parse(z.object({ store_unit: money.optional(), customer_unit: money.optional(), reset: z.boolean().optional() }).strict(), req.body);
  const rates = await costbook.setRate(req.user.tenantId, kind, b, req.user.id);
  await audit.fromReq(req, { action: 'cost_rate.update', entityType: 'cost_rate', entityId: null, after: { kind, ...b } });
  res.json({ rates });
}));

router.post('/rates/recalculate', write, ah(async (req, res) => {
  res.json({ rates: await costbook.recomputeRates(req.user.tenantId) });
}));

module.exports = router;
