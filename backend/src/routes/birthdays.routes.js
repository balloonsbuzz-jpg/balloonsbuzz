// Birthdays: saved from birthday enquiries, with the yearly reminder drip and birthday wish.
const express = require('express');
const { z } = require('zod');
const { ah, parse } = require('../lib/errors');
const { requirePermission } = require('../middleware/auth');
const audit = require('../services/audit.service');
const birthdays = require('../birthdays/birthdays.service');

const router = express.Router();
const uuid = z.string().uuid();

router.get('/', requirePermission('leads:read'), ah(async (req, res) => {
  const f = parse(z.object({ filter: z.enum(['upcoming', 'all', 'stopped']).default('upcoming'), q: z.string().trim().max(100).optional() }), req.query);
  res.json({ birthdays: await birthdays.list(req.user.tenantId, f) });
}));

router.get('/plan', requirePermission('automations:read'), ah(async (req, res) => res.json({ plan: await birthdays.getPlan(req.user.tenantId) })));

router.put('/plan', requirePermission('automations:write'), ah(async (req, res) => {
  const b = parse(z.object({
    enabled: z.boolean().optional(),
    steps: z.array(z.object({ days_before: z.coerce.number(), template: z.string().max(512).nullable().optional() }).strict()).min(1).max(5),
  }).strict(), req.body);
  const before = await birthdays.getPlan(req.user.tenantId);
  const plan = await birthdays.savePlan(req.user.tenantId, b);
  await audit.fromReq(req, { action: 'birthday_plan.update', entityType: 'business_settings', entityId: null, before, after: plan });
  res.json({ plan });
}));

// From a spreadsheet the browser has read: [{ row, name, phone, dob }]
router.post('/import', requirePermission('leads:write'), ah(async (req, res) => {
  const cell = z.union([z.string(), z.number()]).nullable().optional().transform((v) => (v == null ? '' : String(v).slice(0, 200)));
  const b = parse(z.object({
    file_name: z.string().max(200).optional(),
    rows: z.array(z.object({ row: z.number().int().min(1).optional(), name: cell, phone: cell, dob: cell }).strict()).min(1).max(5000),
  }).strict(), req.body);
  const result = await birthdays.importRows(req.user.tenantId, b.rows, b.file_name);
  await audit.fromReq(req, { action: 'birthday.import', entityType: 'birthday', entityId: null,
    after: { file: b.file_name || null, rows: b.rows.length, added: result.added, existing: result.existing, skipped: result.skipped.length } });
  res.json(result);
}));

router.patch('/:id', requirePermission('leads:write'), ah(async (req, res) => {
  const id = parse(uuid, req.params.id);
  const b = parse(z.object({
    person_name: z.string().trim().max(100).nullable().transform((v) => v || null),
    birth_month: z.coerce.number().int().min(1).max(12),
    birth_day: z.coerce.number().int().min(1).max(31),
    age_then: z.coerce.number().int().min(0).max(120).nullable(),
    notes: z.string().trim().max(1000).nullable().transform((v) => v || null),
    status: z.enum(['active', 'stopped']),
  }).partial().strict(), req.body);
  const { before, after } = await birthdays.update(req.user.tenantId, id, b, req.user.fullName || 'the team');
  await audit.fromReq(req, { action: 'birthday.update', entityType: 'birthday', entityId: id,
    before: Object.fromEntries(Object.keys(b).map((k) => [k, before[k]])), after: b });
  res.json({ birthday: after });
}));

module.exports = router;
