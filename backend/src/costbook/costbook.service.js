// Cost book: past decorations with their costing, the item rate card derived from them, and the
// estimate for a photo a customer sends. Store costs and floors are internal: callers that talk to
// the customer (the bot) only ever get the customer price range.
const { query, withTx } = require('../db/pool');
const { notFound, badRequest } = require('../lib/errors');
const { KINDS, BY_KEY, PIECE_KINDS, JOB_KINDS } = require('./kinds');

const LIST_COLS = `id, ref, title, event_date, items, store_total, customer_total, final_min, final_max, features, status,
  read_error, notes, checked_at, updated_at, (photo IS NOT NULL) AS has_photo, (sheet IS NOT NULL) AS has_sheet`;

async function list(tenantId) {
  const { rows } = await query(`SELECT ${LIST_COLS} FROM cost_records WHERE tenant_id = $1 ORDER BY ref`, [tenantId]);
  return rows;
}

async function image(tenantId, id, which) {
  const col = which === 'sheet' ? 'sheet' : 'photo';
  const { rows: [r] } = await query(`SELECT ${col} AS data, ${col}_mime AS mime FROM cost_records WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  if (!r?.data) throw notFound('Image not found');
  return r;
}

/** Corrections from the Cost book page. Totals left out are recalculated from the rows. */
async function update(tenantId, id, b, userId) {
  const { rows: [cur] } = await query(`SELECT id FROM cost_records WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  if (!cur) throw notFound('Record not found');
  const set = {};
  if (b.items) {
    for (const it of b.items) if (!BY_KEY.has(it.kind)) throw badRequest(`Unknown item kind "${it.kind}"`);
    set.items = JSON.stringify(b.items);
  }
  for (const k of ['title', 'event_date', 'store_total', 'customer_total', 'final_min', 'final_max', 'notes', 'status']) if (b[k] !== undefined) set[k] = b[k];
  if (b.status === 'checked') { set.checked_by = userId; set.checked_at = new Date(); }
  const keys = Object.keys(set);
  if (keys.length) {
    await query(`UPDATE cost_records SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND tenant_id = $2`,
      [id, tenantId, ...keys.map((k) => set[k])]);
  }
  await recomputeRates(tenantId);
  const { rows: [r] } = await query(`SELECT ${LIST_COLS} FROM cost_records WHERE id = $1`, [id]);
  return r;
}

/** Saves what the AI read from one notebook document (import script). */
async function upsertRead(tenantId, { ref, photo, photoMime, sheet, sheetMime, read, features, error }) {
  const s = read || {};
  await query(
    `INSERT INTO cost_records (tenant_id, ref, title, event_date, items, store_total, customer_total, final_min, final_max, features,
                               photo, photo_mime, sheet, sheet_mime, read_error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (tenant_id, ref) DO UPDATE SET
       title = EXCLUDED.title, event_date = EXCLUDED.event_date, items = EXCLUDED.items, store_total = EXCLUDED.store_total,
       customer_total = EXCLUDED.customer_total, final_min = EXCLUDED.final_min, final_max = EXCLUDED.final_max,
       features = EXCLUDED.features, photo = EXCLUDED.photo, photo_mime = EXCLUDED.photo_mime, sheet = EXCLUDED.sheet,
       sheet_mime = EXCLUDED.sheet_mime, read_error = EXCLUDED.read_error
     WHERE cost_records.status = 'ai_read'`,          // never overwrite a page the team has checked
    [tenantId, ref, s.title || null, s.event_date || null, JSON.stringify(s.items || []), s.store_total ?? null, s.customer_total ?? null,
      s.final_min ?? null, s.final_max ?? null, JSON.stringify(features || {}), photo || null, photoMime || null, sheet || null, sheetMime || null, error || null]);
}

// ── rate card ───────────────────────────────────────────────────
const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

/** Typical cost and customer price per item, from every usable record. Manual rates are kept. */
function deriveRates(records) {
  const acc = Object.fromEntries(KINDS.map((k) => [k.key, { store: [], customer: [] }]));
  for (const rec of records) {
    const perJob = Object.fromEntries(JOB_KINDS.map((k) => [k, { store: 0, customer: 0, seen: false }]));
    for (const it of rec.items || []) {
      const k = BY_KEY.get(it.kind);
      if (!k) continue;
      if (k.unit === 'job') {
        const j = perJob[it.kind];
        j.seen = true; j.store += Number(it.store_total) || 0; j.customer += Number(it.customer_total) || 0;
      } else if (Number(it.qty) > 0) {
        if (Number(it.store_total) > 0) acc[it.kind].store.push(Number(it.store_total) / Number(it.qty));
        if (Number(it.customer_total) > 0) acc[it.kind].customer.push(Number(it.customer_total) / Number(it.qty));
      }
    }
    for (const [kind, j] of Object.entries(perJob)) {
      if (!j.seen) continue;
      if (j.store > 0) acc[kind].store.push(j.store);
      if (j.customer > 0) acc[kind].customer.push(j.customer);
    }
  }
  return KINDS.map((k) => ({
    kind: k.key, store_unit: r2(median(acc[k.key].store)), customer_unit: r2(median(acc[k.key].customer)),
    samples: Math.max(acc[k.key].store.length, acc[k.key].customer.length),
  }));
}

async function usableRecords(tenantId) {
  const { rows } = await query(
    `SELECT id, ref, title, items, features, store_total, customer_total, final_min, final_max FROM cost_records
      WHERE tenant_id = $1 AND status <> 'excluded' AND read_error IS NULL`, [tenantId]);
  return rows;
}

async function recomputeRates(tenantId) {
  const derived = deriveRates(await usableRecords(tenantId));
  await withTx(async (c) => {
    for (const d of derived) {
      await c.query(
        `INSERT INTO cost_rates (tenant_id, kind, store_unit, customer_unit, samples) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, kind) DO UPDATE SET samples = EXCLUDED.samples,
           store_unit = CASE WHEN cost_rates.is_manual THEN cost_rates.store_unit ELSE EXCLUDED.store_unit END,
           customer_unit = CASE WHEN cost_rates.is_manual THEN cost_rates.customer_unit ELSE EXCLUDED.customer_unit END`,
        [tenantId, d.kind, d.store_unit, d.customer_unit, d.samples]);
    }
  });
  return rates(tenantId);
}

async function rates(tenantId) {
  const { rows } = await query(`SELECT kind, store_unit, customer_unit, samples, is_manual, updated_at FROM cost_rates WHERE tenant_id = $1`, [tenantId]);
  const by = new Map(rows.map((r) => [r.kind, r]));
  return KINDS.map((k) => ({ ...k, ...(by.get(k.key) || { store_unit: null, customer_unit: null, samples: 0, is_manual: false }), kind: k.key }));
}

/** A rate set by hand (null resets it to the value worked out from the cost book). */
async function setRate(tenantId, kind, { store_unit: s, customer_unit: c, reset }, userId) {
  if (!BY_KEY.has(kind)) throw notFound('Unknown item');
  if (reset) {
    await query(`UPDATE cost_rates SET is_manual = false, updated_by = $3 WHERE tenant_id = $1 AND kind = $2`, [tenantId, kind, userId]);
    return recomputeRates(tenantId);
  }
  await query(
    `INSERT INTO cost_rates (tenant_id, kind, store_unit, customer_unit, is_manual, updated_by) VALUES ($1,$2,$3,$4,true,$5)
     ON CONFLICT (tenant_id, kind) DO UPDATE SET store_unit = EXCLUDED.store_unit, customer_unit = EXCLUDED.customer_unit,
       is_manual = true, updated_by = EXCLUDED.updated_by`, [tenantId, kind, s ?? null, c ?? null, userId]);
  return rates(tenantId);
}

// ── estimate ────────────────────────────────────────────────────
const vec = (counts) => PIECE_KINDS.map((k) => Math.log1p(Number(counts?.[k]) || 0));
function similarity(a, b) {
  const x = vec(a); const y = vec(b);
  const dot = x.reduce((s, v, i) => s + v * y[i], 0);
  const n = Math.sqrt(x.reduce((s, v) => s + v * v, 0)) * Math.sqrt(y.reduce((s, v) => s + v * v, 0));
  return n ? dot / n : 0;
}

/** Counts from a notebook page, for comparing with a photo when the photo was not read. */
function countsFromItems(items) {
  const c = {};
  for (const it of items || []) {
    if (BY_KEY.get(it.kind)?.unit === 'piece' && Number(it.qty) > 0) c[it.kind] = (c[it.kind] || 0) + Number(it.qty);
  }
  return c;
}

const roundTo = (x, step, dir = 'round') => Math[dir](x / step) * step;

/**
 * Price of what a photo shows.
 * @param {{counts:object}} features from readPhoto
 * @param {Array} rateRows from rates()
 * @param {Array} records usable cost records
 * @param {number} marginPct lowest price = cost x (1 + marginPct/100)
 * @returns {{customer:number, store:number, low:number, high:number, floor:number, lines:Array, similar:Array, missing:string[]}}
 */
function estimate(features, rateRows, records, marginPct = 25) {
  const rate = new Map(rateRows.map((r) => [r.kind, r]));
  const lines = []; const missing = [];
  let customer = 0; let store = 0;
  for (const [kind, qty] of Object.entries(features.counts || {})) {
    const r = rate.get(kind);
    if (!r || r.customer_unit == null) { missing.push(kind); continue; }
    const c = qty * Number(r.customer_unit); const s = qty * Number(r.store_unit ?? r.customer_unit * 0.55);
    customer += c; store += s;
    lines.push({ kind, label: BY_KEY.get(kind).label, qty, customer: Math.round(c), store: Math.round(s) });
  }
  for (const kind of JOB_KINDS) {
    const r = rate.get(kind);
    if (!r || r.customer_unit == null) continue;
    customer += Number(r.customer_unit); store += Number(r.store_unit ?? 0);
    lines.push({ kind, label: BY_KEY.get(kind).label, qty: 1, customer: Math.round(r.customer_unit), store: Math.round(r.store_unit ?? 0) });
  }

  // The closest past decorations: when one is very close, lean on what it was actually quoted.
  const similar = records
    .map((rec) => ({ rec, score: similarity(features.counts, rec.features?.counts && Object.keys(rec.features.counts).length ? rec.features.counts : countsFromItems(rec.items)) }))
    .filter((x) => x.score > 0.5 && Number(x.rec.customer_total) > 0)
    .sort((a, b) => b.score - a.score).slice(0, 3);
  const best = similar[0];
  if (best && best.score >= 0.85) {
    customer = (customer + Number(best.rec.customer_total)) / 2;
    if (Number(best.rec.store_total) > 0) store = (store + Number(best.rec.store_total)) / 2;
  }

  const mid = roundTo(customer, 100);
  const low = roundTo(customer * 0.9, 100, 'floor');
  const high = roundTo(customer * 1.1, 100, 'ceil');
  const floor = Math.min(high, roundTo(store * (1 + marginPct / 100), 50, 'ceil'));
  return {
    customer: mid, store: Math.round(store), low, high, floor, lines, missing,
    similar: similar.map((x) => ({ ref: x.rec.ref, title: x.rec.title, score: Math.round(x.score * 100) / 100, customer_total: Number(x.rec.customer_total), final_max: x.rec.final_max == null ? null : Number(x.rec.final_max) })),
  };
}

module.exports = {
  list, image, update, upsertRead, rates, setRate, recomputeRates, usableRecords, deriveRates, estimate, similarity, countsFromItems,
};
