// Reads images with the AI model (DeepSeek and other OpenAI-compatible models accept images as
// data URLs): a customer's reference photo -> items seen; a notebook page -> the costing table.
const { resolveEndpoint, callOnce } = require('../agent/provider');
const { KINDS, PIECE_KINDS } = require('./kinds');

const KIND_LIST = KINDS.map((k) => `${k.key} (${k.label})`).join('; ');

/** Pulls the first JSON object out of a model reply (it may wrap it in ```json fences or prose). */
function parseJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('The AI did not return JSON');
  return JSON.parse(s.slice(start, end + 1));
}

/**
 * One image question with a JSON answer.
 * @param {object} cfg ai_agent_config row (model, key, base URL); settings.vision_model overrides the model
 */
async function askImage(cfg, prompt, buffer, mime = 'image/jpeg', { maxTokens = 24000, timeoutMs = 240_000, think = true } = {}) {
  const { url, apiKey } = resolveEndpoint(cfg);
  const model = cfg.settings?.vision_model || cfg.model;
  const body = {
    model, temperature: 0.1, max_tokens: maxTokens,
    // DeepSeek's thinking step takes 40-60 s on a photo and counted worse; without it: under 2 s.
    ...(!think && cfg.provider === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
    messages: [{ role: 'user', content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: `data:${mime};base64,${Buffer.from(buffer).toString('base64')}` } },
    ] }],
  };
  // Reasoning models sometimes think past the budget and answer nothing: one more try.
  const total = { input: 0, cached: 0, output: 0 };
  let last = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const data = await callOnce({ url, apiKey, body, timeoutMs });
    const choice = data.choices?.[0];
    const u = data.usage || {};
    total.input += u.prompt_tokens || 0;
    total.cached += u.prompt_cache_hit_tokens || u.prompt_tokens_details?.cached_tokens || 0;
    total.output += u.completion_tokens || 0;
    try {
      return { json: parseJson(choice?.message?.content), usage: total, model: data.model || model };
    } catch {
      last = `finish: ${choice?.finish_reason || '?'}, ${u.completion_tokens || 0} tokens`;
    }
  }
  throw new Error(`The AI did not return JSON (${last})`);
}

const PHOTO_PROMPT = `You price balloon decorations for a decorator in Hyderabad. Look at this photo and count what is needed to build it.
Item kinds (use only these keys): ${KIND_LIST}.
Answer with JSON only:
{"is_decoration": true|false, "theme": "short theme name or empty", "description": "one short sentence",
 "counts": {"balloon": n, "chrome_balloon": n, ...piece kinds you can see, with your best count}}
Balloons: count one section and scale to the whole decoration (a full arch or frame usually has 150-400). "balloon" is the
total of plain/pastel/metallic ones, "chrome_balloon" the shiny chrome ones, "foil_balloon" foil shapes, letters and numbers.
Leave out kinds you cannot see. Do not include transport, labour or consumables.`;

/** What a decoration photo contains. */
async function readPhoto(cfg, buffer, mime) {
  const r = await askImage(cfg, PHOTO_PROMPT, buffer, mime, { maxTokens: 1500, timeoutMs: 60_000, think: false });
  const counts = {};
  for (const [k, v] of Object.entries(r.json.counts || {})) {
    const n = Math.round(Number(v));
    if (PIECE_KINDS.includes(k) && Number.isFinite(n) && n > 0 && n < 5000) counts[k] = n;
  }
  return {
    features: { is_decoration: r.json.is_decoration !== false, theme: String(r.json.theme || '').slice(0, 80), description: String(r.json.description || '').slice(0, 300), counts },
    usage: r.usage, model: r.model,
  };
}

const SHEET_PROMPT = `This is a handwritten notebook page of a balloon decorator: a checklist table with two money columns,
"Store estimation" (what it costs the decorator) and "Customer estimation" (the price quoted to the customer),
then totals and often a "Final" price (what it sold for, sometimes a range like "9.5k to 10k").
Transcribe every row. For each row give the item as written, the best matching kind from this list, the quantity,
and the row total in each column (in rupees; "-" or blank = null).
Kinds: ${KIND_LIST}.
Answer with JSON only:
{"date": "YYYY-MM-DD or null", "title": "what the decoration is, short",
 "items": [{"name": "...", "kind": "...", "qty": n|null, "store_total": n|null, "customer_total": n|null}],
 "store_total": n|null, "customer_total": n|null, "final_min": n|null, "final_max": n|null}
Sub-rows under a group (e.g. balloon colours under "Balloons - 300") are separate items. Use the written totals at the
bottom for store_total and customer_total. If only one final price is written, put it in both final_min and final_max.`;

/** The costing table of a notebook page. */
async function readSheet(cfg, buffer, mime) {
  const r = await askImage(cfg, SHEET_PROMPT, buffer, mime, { maxTokens: 40000, timeoutMs: 420_000 });
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Math.round(Number(v) * 100) / 100);
  const known = new Set(KINDS.map((k) => k.key));
  const items = (Array.isArray(r.json.items) ? r.json.items : []).slice(0, 80).map((it) => ({
    name: String(it.name || '').slice(0, 120),
    kind: known.has(it.kind) ? it.kind : 'props',
    qty: num(it.qty),
    store_total: num(it.store_total),
    customer_total: num(it.customer_total),
  })).filter((it) => it.name);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(r.json.date || '') ? r.json.date : null;
  return {
    sheet: {
      title: String(r.json.title || '').slice(0, 120) || null, event_date: date, items,
      store_total: num(r.json.store_total), customer_total: num(r.json.customer_total),
      final_min: num(r.json.final_min), final_max: num(r.json.final_max ?? r.json.final_min),
    },
    usage: r.usage, model: r.model,
  };
}

module.exports = { readPhoto, readSheet, askImage, parseJson };
