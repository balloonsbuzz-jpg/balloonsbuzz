// Public API, /api/v1: for the business's own systems (website forms, CRM, scripts).
// Auth: "Authorization: Bearer <API key>" (Settings → API). No cookies, so no CSRF header needed.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { ah, parse } = require('../lib/errors');
const { env } = require('../config/env');
const keys = require('../publicapi/keys.service');
const api = require('../publicapi/send.service');

const router = express.Router();
router.use(keys.authenticate);
router.use(rateLimit({
  windowMs: 60_000, limit: env.NODE_ENV === 'test' ? 100_000 : 120, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `apikey:${req.apiKey.id}`,
  message: { error: 'Too many requests for this API key (120 a minute). Please slow down.' },
}));

const to = z.string().trim().min(6).max(25);
const from = z.string().trim().min(1).max(25).optional();
const reference = z.string().trim().max(100).optional();
const value = z.union([z.string(), z.number()]).transform(String).pipe(z.string().max(1024));

router.get('/account', ah(async (req, res) => {
  res.json({ key: req.apiKey.name, ...(await api.account(req.apiKey.tenantId)) });
}));

router.get('/templates', ah(async (req, res) => {
  const q = parse(z.object({ from, all: z.enum(['true', 'false']).optional() }), req.query);
  res.json({ templates: await api.templates(req.apiKey.tenantId, { from: q.from, all: q.all === 'true' }) });
}));

router.post('/messages/template', ah(async (req, res) => {
  const b = parse(z.object({
    to, from, reference,
    template: z.string().trim().min(1).max(512),
    language: z.string().trim().min(2).max(15).optional(),
    variables: z.union([z.array(value).max(30), z.record(z.string().regex(/^\{?\{?\d{1,2}\}?\}?$/), value)]).optional(),
    name: z.string().trim().min(1).max(80).optional(),
  }).strict(), req.body || {});
  res.status(202).json({ message: await api.sendTemplate(req.apiKey, b) });
}));

router.post('/messages/text', ah(async (req, res) => {
  const b = parse(z.object({ to, from, reference, text: z.string().trim().min(1).max(4096) }).strict(), req.body || {});
  res.status(202).json({ message: await api.sendText(req.apiKey, b) });
}));

router.get('/messages/:id', ah(async (req, res) => {
  const id = parse(z.string().uuid(), req.params.id);
  res.json({ message: await api.status(req.apiKey.tenantId, id) });
}));

router.use((req, res) => res.status(404).json({ error: 'Not found. See Settings → API for the endpoints.' }));

module.exports = router;
