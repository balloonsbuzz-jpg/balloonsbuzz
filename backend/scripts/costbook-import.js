#!/usr/bin/env node
/**
 * Reads the cost book (zip of Word documents: one decoration photo + one handwritten costing page each)
 * with the AI model, saves every page to the Cost book and recalculates the rate card.
 *
 *   npm run costbook:import -- "D:\Downloads\Balloons_Buzz_61_Decoration_Documents.zip" [--only D001,D038] [--missing] [--dry]
 *   --missing: only pages not saved yet or that could not be read
 *
 * Pages the team has marked "checked" are never overwritten. Safe to run again.
 */
const path = require('path');
const fs = require('fs');
const yauzl = require('yauzl');
const { pool, query } = require('../src/db/pool');
const { env } = require('../src/config/env');
const vision = require('../src/costbook/vision');
const costbook = require('../src/costbook/costbook.service');

const openZip = (src) => new Promise((resolve, reject) => {
  const done = (err, zip) => {
    if (err) return reject(err);
    const entries = [];
    zip.on('entry', (e) => { if (!e.fileName.endsWith('/')) entries.push(e); zip.readEntry(); });
    zip.once('end', () => resolve({ zip, entries }));
    zip.once('error', reject);
    zip.readEntry();
  };
  const opts = { lazyEntries: true, autoClose: false, validateEntrySizes: true };
  if (Buffer.isBuffer(src)) yauzl.fromBuffer(src, opts, done); else yauzl.open(src, opts, done);
});
const read = (zip, entry) => new Promise((resolve, reject) => {
  if (entry.uncompressedSize > 40 * 1024 * 1024) return reject(new Error('file too large'));
  zip.openReadStream(entry, (err, s) => {
    if (err) return reject(err);
    const chunks = [];
    s.on('data', (c) => chunks.push(c)); s.once('end', () => resolve(Buffer.concat(chunks))); s.once('error', reject);
  });
});
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** The decoration photo and the notebook page of one document (image1 = photo, last image = page). */
async function imagesOf(docx) {
  const { zip, entries } = await openZip(docx);
  const media = entries.filter((e) => /^word\/media\/image\d+\.(jpe?g|png|webp)$/i.test(e.fileName))
    .sort((a, b) => Number(a.fileName.match(/image(\d+)/)[1]) - Number(b.fileName.match(/image(\d+)/)[1]));
  const out = [];
  for (const e of media) out.push({ buffer: await read(zip, e), mime: MIME[e.fileName.split('.').pop().toLowerCase()] });
  zip.close();
  if (out.length < 2) throw new Error(`expected a photo and a notebook page, found ${out.length} image(s)`);
  return { photo: out[0], sheet: out[out.length - 1] };
}

async function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) throw new Error('Usage: npm run costbook:import -- <path to zip> [--only D001,D038] [--dry]');
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg > -1 ? new Set(process.argv[onlyArg + 1].split(',').map((s) => s.trim().toUpperCase())) : null;
  const dry = process.argv.includes('--dry');
  const missingOnly = process.argv.includes('--missing');

  const { rows: [t] } = await query(`SELECT id FROM tenants WHERE slug = $1`, [env.DEFAULT_TENANT_SLUG]);
  const { rows: [cfg] } = await query(`SELECT * FROM ai_agent_config WHERE tenant_id = $1`, [t.id]);
  let done = new Set();
  if (missingOnly) {
    const { rows } = await query(`SELECT ref FROM cost_records WHERE tenant_id = $1 AND read_error IS NULL`, [t.id]);
    done = new Set(rows.map((r) => r.ref));
  }
  const { zip, entries } = await openZip(file);
  const docs = entries.filter((e) => /\.docx$/i.test(e.fileName))
    .map((e) => ({ e, ref: (path.basename(e.fileName).match(/(D\d{3})/i) || [])[1]?.toUpperCase() }))
    .filter((d) => d.ref && (!only || only.has(d.ref)) && !done.has(d.ref))
    .sort((a, b) => a.ref.localeCompare(b.ref));
  console.log(`${docs.length} documents · model ${cfg.settings?.vision_model || cfg.model}${dry ? ' · dry run' : ''}`);

  const usage = { input: 0, output: 0 };
  let ok = 0; let failed = 0;
  const queue = [...docs];
  const worker = async () => {
    for (let d = queue.shift(); d; d = queue.shift()) {
      let images = null; let sheet = null; let features = null; let error = null;
      try {
        images = await imagesOf(await read(zip, d.e));
        const [s, p] = await Promise.all([vision.readSheet(cfg, images.sheet.buffer, images.sheet.mime), vision.readPhoto(cfg, images.photo.buffer, images.photo.mime)]);
        sheet = s.sheet; features = p.features;
        for (const u of [s.usage, p.usage]) { usage.input += u.input; usage.output += u.output; }
        ok += 1;
        console.log(`${d.ref}  ${sheet.items.length} rows · cost ${sheet.store_total ?? '?'} · quote ${sheet.customer_total ?? '?'} · final ${sheet.final_min ?? '?'}${sheet.final_max && sheet.final_max !== sheet.final_min ? `-${sheet.final_max}` : ''} · ${features.theme || ''}`);
      } catch (err) {
        error = String(err.message).slice(0, 300); failed += 1;
        console.log(`${d.ref}  FAILED: ${error}`);
      }
      if (!dry) {
        // The database connection can drop while the AI thinks for minutes: retry the save.
        for (let attempt = 1; ; attempt += 1) {
          try {
            await costbook.upsertRead(t.id, {
              ref: d.ref, photo: images?.photo.buffer, photoMime: images?.photo.mime, sheet: images?.sheet.buffer, sheetMime: images?.sheet.mime,
              read: sheet, features, error,
            });
            break;
          } catch (err) {
            if (attempt >= 4) { console.log(`${d.ref}  NOT SAVED: ${err.message}`); break; }
            await new Promise((r) => setTimeout(r, 3000 * attempt));
          }
        }
      }
    }
  };
  // Even if some pages fail, the rate card reflects every page saved so far.
  await Promise.allSettled([worker(), worker()]);
  zip.close();
  if (!dry) {
    const rates = await costbook.recomputeRates(t.id);
    console.log('\nRate card (per piece, or per job):');
    for (const r of rates) if (r.customer_unit != null || r.store_unit != null) console.log(`  ${r.label.padEnd(52)} cost ${String(r.store_unit ?? '-').padStart(8)}  customer ${String(r.customer_unit ?? '-').padStart(8)}  (${r.samples} entries)`);
  }
  console.log(`\nRead ${ok}, failed ${failed}. AI tokens: ${usage.input} in, ${usage.output} out.`);
}

main()
  .catch((err) => { console.error(`costbook-import: ${err.message}`); process.exitCode = 1; })
  .finally(() => pool.end());
