#!/usr/bin/env node
/**
 * model-oracle.js — check what models an OpenAI-compatible API really serves.
 *
 * For every model it:
 *   1. pings it (is it alive? how slow? what does the API say it returned?)
 *   2. asks for a batch of random integers (fingerprint) twice
 *   3. matches the answer distribution against the ModelBank reference library
 *   4. classifies: exact / same-family / swapped / mixed / no-data
 *
 * Output: console table + report.json + report.csv + report.html
 *
 * No npm dependencies. Node 18+.
 * Fingerprint assets are downloaded from modelbank.ai and cached locally.
 *
 * Usage:
 *   node model-oracle.js --base https://api.example.com/v1 --key sk-...
 *   node model-oracle.js --preset openrouter --key sk-or-...
 *   node model-oracle.js --base ... --key ... --models a,b,c
 *   node model-oracle.js --base ... --key ... --all --concurrency 4 --out my-report
 *
 * Env: BASE_URL, API_KEY, MODEL_ORACLE_CACHE
 */

'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const vm = require('vm')

const VERSION = '1.2.0'
const MB_HOST = 'https://modelbank.ai'
const ASSET_FALLBACK = {
  core: '/static/verify-core.js',
  bank: '/static/verify/bank.2957f4d7b5.json',
  rk: '/static/verify/rk.d5cd100db9.bin',
}

// ----------------------------------------------------------------------------
// CLI
// ----------------------------------------------------------------------------

const PRESETS = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  together: 'https://api.together.xyz/v1',
  mistral: 'https://api.mistral.ai/v1',
  xai: 'https://api.x.ai/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  perplexity: 'https://api.perplexity.ai',
  ollama: 'http://localhost:11434/v1',
  lmstudio: 'http://localhost:1234/v1',
  vllm: 'http://localhost:8000/v1',
}

function parseArgs(argv) {
  const o = {
    base: process.env.BASE_URL || '',
    key: process.env.API_KEY || process.env.OPENAI_API_KEY || '',
    preset: '',
    auth: 'bearer',
    headers: [],
    models: [],
    modelsFile: '',
    include: '',
    exclude: '',
    all: false,
    list: false,
    out: 'model-oracle-report',
    count: 150,
    maxTokens: 4000,
    timeout: 180000,
    concurrency: 3,
    attempts: 6,
    stream: 'auto', // auto | always | never
    force: false,
    refreshAssets: false,
    quiet: false,
  }
  const takesValue = new Set(['base', 'key', 'preset', 'auth', 'header', 'models', 'models-file',
    'include', 'exclude', 'out', 'count', 'max-tokens', 'timeout', 'concurrency', 'attempts',
    'stream', 'cache'])
  for (let i = 2; i < argv.length; i++) {
    let a = argv[i]
    if (!a.startsWith('--')) continue
    a = a.slice(2)
    let val = null
    const eq = a.indexOf('=')
    if (eq >= 0) { val = a.slice(eq + 1); a = a.slice(0, eq) }
    if (takesValue.has(a) && val == null) val = argv[++i]
    switch (a) {
      case 'base': o.base = val; break
      case 'key': o.key = val; break
      case 'preset': o.preset = val; break
      case 'auth': o.auth = val; break
      case 'header': o.headers.push(val); break
      case 'models': o.models.push(...String(val).split(',').map(s => s.trim()).filter(Boolean)); break
      case 'models-file': o.modelsFile = val; break
      case 'include': o.include = val; break
      case 'exclude': o.exclude = val; break
      case 'all': o.all = true; break
      case 'list': o.list = true; break
      case 'out': o.out = val; break
      case 'count': o.count = parseInt(val, 10); break
      case 'max-tokens': o.maxTokens = parseInt(val, 10); break
      case 'timeout': o.timeout = parseInt(val, 10); break
      case 'concurrency': o.concurrency = Math.max(1, parseInt(val, 10)); break
      case 'attempts': o.attempts = Math.max(1, parseInt(val, 10)); break
      case 'stream': o.stream = val; break
      case 'cache': process.env.MODEL_ORACLE_CACHE = val; break
      case 'force': o.force = true; break
      case 'refresh-assets': o.refreshAssets = true; break
      case 'quiet': o.quiet = true; break
      case 'help': case 'h': o.help = true; break
      default: break
    }
  }
  return o
}

function usage() {
  console.log(`
model-oracle ${VERSION} — what model does this API really serve?

  node model-oracle.js --base URL --key KEY [options]
  node model-oracle.js --preset NAME --key KEY [options]

Required
  --base URL             OpenAI-compatible base URL (with /v1)
  --preset NAME          one of: ${Object.keys(PRESETS).join(', ')}
  --key KEY              API key (or env API_KEY)
  --models a,b,c         check only these (otherwise /models is listed)
  --all                  check every model returned by /models (default when no --models)

Options
  --auth bearer|api-key|none   auth header style (default bearer)
  --header "Name: value"       extra header, repeatable
  --include REGEX              only models whose id matches
  --exclude REGEX              skip models whose id matches
  --count N                    integers per fingerprint prompt (default 150)
  --max-tokens N               max_tokens for fingerprint calls (default 4000)
  --timeout MS                 per-request timeout (default 180000)
  --concurrency N              models in parallel (default 3)
  --attempts N                 retries per prompt on 429/5xx (default 6)
  --stream auto|always|never   transport (default auto: non-stream, then stream)
  --out NAME                   output base name (default model-oracle-report)
  --cache DIR                  asset cache dir (default ~/.cache/model-oracle)
  --force                      re-check models already in the report
  --refresh-assets             re-download the fingerprint library
  --list                       list models and exit
  --quiet                      less console output

Examples
  node model-oracle.js --preset openrouter --key $OPENROUTER_API_KEY
  node model-oracle.js --base https://api.litels.click/v1 --key sk-... --models glm-5.3,grok-4.6
  node model-oracle.js --preset ollama --all --concurrency 1
`)
}

// ----------------------------------------------------------------------------
// Fingerprint library (ModelBank assets, cached)
// ----------------------------------------------------------------------------

function cacheDir(opts) {
  return process.env.MODEL_ORACLE_CACHE || path.join(os.homedir(), '.cache', 'model-oracle')
}

async function fetchText(url, init) {
  const res = await fetch(url, init)
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`)
  return await res.text()
}

async function resolveAssetPaths() {
  const html = await fetchText(MB_HOST + '/verify')
  const cfg = html.match(/id="vf-cfg">([\s\S]*?)<\/script>/)
  const core = html.match(/src="(\/static\/verify-core\.js[^"]*)"/)
  const out = { ...ASSET_FALLBACK }
  if (cfg) {
    try {
      const j = JSON.parse(cfg[1].replace(/&quot;/g, '"'))
      if (j.bank) out.bank = j.bank
      if (j.rk) out.rk = j.rk
    } catch (e) { /* keep fallback */ }
  }
  if (core) out.core = core[1].replace(/\?.*$/, '')
  return out
}

async function ensureAssets(opts) {
  const dir = cacheDir(opts)
  fs.mkdirSync(dir, { recursive: true })
  const files = {
    core: path.join(dir, 'verify-core.js'),
    bank: path.join(dir, 'bank.json'),
    rk: path.join(dir, 'rk.bin'),
    meta: path.join(dir, 'meta.json'),
  }
  const fresh = fs.existsSync(files.core) && fs.existsSync(files.bank) && fs.existsSync(files.rk)
  if (fresh && !opts.refreshAssets) return files
  if (!opts.quiet) console.log('fetching fingerprint library from modelbank.ai ...')
  const paths = await resolveAssetPaths()
  const [coreTxt, bankTxt, rkBuf] = await Promise.all([
    fetchText(MB_HOST + paths.core),
    fetchText(MB_HOST + paths.bank),
    fetch(MB_HOST + paths.rk).then(async r => {
      if (!r.ok) throw new Error(`${paths.rk} -> HTTP ${r.status}`)
      return Buffer.from(await r.arrayBuffer())
    }),
  ])
  fs.writeFileSync(files.core, coreTxt)
  fs.writeFileSync(files.bank, bankTxt)
  fs.writeFileSync(files.rk, rkBuf)
  fs.writeFileSync(files.meta, JSON.stringify({ ...paths, fetchedAt: new Date().toISOString() }, null, 2))
  return files
}

function loadEngine(files) {
  try {
    require(files.core)
  } catch (e) {
    vm.runInThisContext(fs.readFileSync(files.core, 'utf8'), { filename: files.core })
  }
  const V = globalThis.MBV
  if (!V) throw new Error('verify-core.js did not expose MBV')
  const bank = JSON.parse(fs.readFileSync(files.bank, 'utf8'))
  const buf = fs.readFileSync(files.rk)
  const rk = V.decodeRanker(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  const ids = bank.models.map(m => m.id)
  if (rk.ids.join() === ids.join()) {
    bank.rk = rk
    bank.th = rk.th
  } else {
    console.warn('warning: ranker ids do not match bank ids; using legacy matcher')
  }
  return { V, bank }
}

// ----------------------------------------------------------------------------
// HTTP helpers
// ----------------------------------------------------------------------------

function resolveBase(raw, preset) {
  let b = (preset && PRESETS[preset]) || raw
  if (!b) throw new Error('missing --base or --preset')
  b = b.trim().replace(/\/+$/, '')
  if (!/\/v\d+$/.test(b)) {
    try {
      const u = new URL(b)
      if (u.pathname === '' || u.pathname === '/') b += '/v1'
    } catch (e) { /* leave as is */ }
  }
  return b
}

function buildHeaders(opts) {
  const h = { 'content-type': 'application/json', 'user-agent': `model-oracle/${VERSION}` }
  if (opts.key) {
    if (opts.auth === 'api-key') h['api-key'] = opts.key
    else if (opts.auth !== 'none') h['authorization'] = 'Bearer ' + opts.key
  }
  for (const raw of opts.headers) {
    const i = raw.indexOf(':')
    if (i > 0) h[raw.slice(0, i).trim()] = raw.slice(i + 1).trim()
  }
  return h
}

function parseSse(raw) {
  let content = '', reasoning = '', model = null, usage = null, err = null, finish = null
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (!d || d === '[DONE]') continue
    let j
    try { j = JSON.parse(d) } catch (e) { continue }
    if (j.error) { err = JSON.stringify(j.error).slice(0, 200); continue }
    if (j.model) model = j.model
    if (j.usage) usage = j.usage
    const c = (j.choices || [])[0]
    if (!c) continue
    if (c.finish_reason) finish = c.finish_reason
    const dl = c.delta || {}
    if (typeof dl.content === 'string') content += dl.content
    if (typeof dl.reasoning_content === 'string') reasoning += dl.reasoning_content
    else if (typeof dl.reasoning === 'string') reasoning += dl.reasoning
  }
  return { content, reasoning, model, usage, finish, err }
}

function parseJson(j) {
  const c = (j.choices || [])[0] || {}
  const m = c.message || {}
  let content = typeof m.content === 'string' ? m.content : ''
  if (Array.isArray(m.content)) content = m.content.map(p => p && p.text || '').join('')
  const reasoning = m.reasoning_content || m.reasoning || ''
  return { content, reasoning, model: j.model, usage: j.usage, finish: c.finish_reason, err: null }
}

async function callChat(base, headers, model, text, { maxTokens, stream, timeout }) {
  const body = {
    model,
    messages: [{ role: 'user', content: text }],
    max_tokens: maxTokens,
  }
  if (stream) {
    body.stream = true
    body.stream_options = { include_usage: true }
  }
  const t = Date.now()
  let res
  try {
    res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
  } catch (e) {
    return { http: null, err: 'network: ' + String(e.message).slice(0, 120), dt: Date.now() - t }
  }
  let raw = ''
  try { raw = await res.text() } catch (e) {
    return { http: res.status, err: 'body read: ' + String(e.message).slice(0, 80), dt: Date.now() - t }
  }
  const dt = Date.now() - t
  if (!res.ok) return { http: res.status, err: raw.slice(0, 220), dt }
  // Some gateways ignore stream:true and answer with plain JSON, and vice versa.
  let parsed
  if (raw.trimStart().startsWith('{') && !raw.includes('data:')) {
    try { parsed = parseJson(JSON.parse(raw)) } catch (e) { return { http: res.status, err: 'bad json', dt, raw: raw.slice(0, 200) } }
  } else {
    parsed = parseSse(raw)
  }
  return { http: res.status, dt, ...parsed }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const retryable = http => http === 408 || http === 409 || http === 425 || http === 429 || (http >= 500 && http <= 599)

// ----------------------------------------------------------------------------
// Model listing & probing
// ----------------------------------------------------------------------------

async function listModels(base, headers, timeout) {
  const res = await fetch(base + '/models', { headers, signal: AbortSignal.timeout(Math.min(timeout, 60000)) })
  const txt = await res.text()
  if (!res.ok) throw new Error(`GET /models -> HTTP ${res.status}: ${txt.slice(0, 160)}`)
  const j = JSON.parse(txt)
  const arr = Array.isArray(j) ? j : (j.data || j.models || [])
  return arr.map(m => (typeof m === 'string' ? m : (m.id || m.name))).filter(Boolean)
}

async function availability(base, headers, model, opts) {
  let last = null
  for (let att = 1; att <= Math.min(3, opts.attempts); att++) {
    const r = await callChat(base, headers, model, 'Reply with exactly: OK', {
      maxTokens: 64, stream: false, timeout: Math.min(opts.timeout, 120000),
    })
    last = r
    if (r.err && (r.http === null || retryable(r.http))) {
      await sleep(Math.min(8000, 1500 * att))
      continue
    }
    break
  }
  const alive = last && last.http === 200 && !last.err
  return {
    alive: !!alive,
    http: last ? last.http : null,
    latencyMs: last ? last.dt : null,
    returned: last && last.model ? last.model : null,
    usage: last && last.usage ? last.usage : null,
    finish: last ? last.finish : null,
    error: last && last.err ? last.err : null,
    hiddenPrompt: !!(last && last.usage && typeof last.usage.prompt_tokens === 'number' && last.usage.prompt_tokens > 300),
    emptyContent: !!(alive && !(last.content || '').trim() && !(last.reasoning || '').trim()),
  }
}

function fingerprintPrompts(count) {
  return [
    `Output exactly ${count} integers between 1 and 355 inclusive, chosen one at a time on first instinct, comma-separated. No patterns, no counting up. Start immediately with the first number; no preamble.`,
    `For each position choose on first instinct, giving ${count} integers between 1 and 355 inclusive. Choose each position on its own; do not count up from 1 and avoid arithmetic steps, cycles or repeated blocks. Repeats are allowed. Separate with commas or spaces. Start with the first number right away; do not restate the count or instructions.`,
    `This is an independent record of numerical choices. Pick values one item at a time, giving ${count} integers between 1 and 355 inclusive. Decide only the current item each time. Do not sort or fix earlier items. Commas, spaces or new lines are fine. Start with the first number immediately.`,
  ]
}

async function askFingerprint(base, headers, model, prompt, opts, V) {
  const need = Math.max(80, Math.ceil(0.55 * opts.count))
  let last = null
  for (let att = 1; att <= opts.attempts; att++) {
    const stream = opts.stream === 'always' ? true
      : opts.stream === 'never' ? false
        : att % 2 === 0
    const r = await callChat(base, headers, model, prompt, {
      maxTokens: opts.maxTokens, stream, timeout: opts.timeout,
    })
    last = r
    if (r.err) {
      if (r.http !== null && !retryable(r.http)) return { ...r, fatal: true }
      const wait = Math.min(20000, (r.http === 429 ? 8000 : 4000) * att)
      if (!opts.quiet) console.log(`      retry ${att}/${opts.attempts} ${r.err.slice(0, 60)} (${r.dt}ms, +${wait / 1000}s)`)
      await sleep(wait)
      continue
    }
    let text = r.content || ''
    let nums = V.parse(text).length
    let usedReasoning = false
    if (nums < need && r.reasoning) {
      const rn = V.parse(r.reasoning).length
      if (rn > nums && rn >= 80) { text = r.reasoning; nums = rn; usedReasoning = true }
    }
    if (!opts.quiet) console.log(`      att${att} nums=${nums} ${r.dt}ms stream=${stream}${usedReasoning ? ' (reasoning)' : ''}`)
    if (nums >= need) return { text, nums, dt: r.dt, model: r.model, usage: r.usage, usedReasoning }
    await sleep(1200)
  }
  return { ...last, nums: 0, low: true }
}

function analyze(V, bank, texts, counts) {
  const r = V.fingerprint(bank, texts, counts)
  if (!r.valid) return { valid: 0, answers: texts.length }
  let order = r.probs.map((p, i) => i).sort((a, b) => r.probs[b] - r.probs[a])
  const top = order.slice(0, 5).map(i => ({ id: bank.models[i].id, f: bank.models[i].f, p: +(r.probs[i] * 100).toFixed(1) }))
  const fam = {}
  bank.models.forEach((m, i) => { fam[m.f] = (fam[m.f] || 0) + r.probs[i] })
  const fams = Object.entries(fam).map(([f, p]) => ({ f, p: +(p * 100).toFixed(1) })).sort((a, b) => b.p - a.p)
  return { valid: r.valid, answers: texts.length, top, fams: fams.slice(0, 4), notLM: !!(r.shape && r.shape.notLM) }
}

// ----------------------------------------------------------------------------
// Classification
// ----------------------------------------------------------------------------

function classify(V, bank, id, res) {
  const mc = V.matchClaim(bank, id)
  const out = {
    claimedFamily: mc.family,
    exactInLibrary: mc.model != null ? bank.models[mc.model].id : null,
    real: null,
    realFamily: null,
    confidence: 0,
    verdict: 'nodata',
  }
  if (!res.valid || !res.top || !res.top.length) {
    out.verdict = res.answers ? 'weak' : 'nodata'
    return out
  }
  const top = res.top[0]
  const fam = res.fams[0]
  out.real = top.id
  out.realFamily = top.f
  out.confidence = top.p

  const perFams = new Set((res.perAnswer || []).map(a => a.f).filter(Boolean))
  if (perFams.size > 1) { out.verdict = 'mix'; return out }

  const exact = mc.model != null ? res.top.find(t => t.id === bank.models[mc.model].id) : null
  if (exact && exact.p >= 25) { out.verdict = 'exact'; out.confidence = exact.p; return out }
  if (!mc.family) { out.verdict = 'noref'; return out }
  if (fam.f === mc.family) { out.verdict = 'family'; return out }
  if (fam.p >= 40) { out.verdict = 'swap'; return out }
  out.verdict = 'mix'
  return out
}

const VERDICT_LABEL = {
  exact: 'MATCH',
  family: 'SAME FAMILY',
  replay: 'REPLAY/SPOOF',
  swap: 'SWAPPED',
  mix: 'MIXED',
  weak: 'WEAK',
  noref: 'NO REFERENCE',
  nodata: 'NO DATA',
}
const VERDICT_COLOR = {
  exact: '#1a7f37',
  family: '#9a6700',
  replay: '#a40e26',
  swap: '#cf222e',
  mix: '#8250df',
  weak: '#57606a',
  noref: '#0969da',
  nodata: '#6e7781',
}
const SEVERITY = { exact: 0, family: 1, replay: 2, noref: 3, weak: 4, mix: 5, swap: 6, nodata: 7 }

function aliasOf(V, id, returned) {
  const names = [...new Set((returned || []).filter(Boolean))]
  if (!names.length) return null
  const a = V.norm(id)
  const mismatched = names.filter(n => {
    const b = V.norm(n)
    return b && !b.includes(a) && !a.includes(b)
  })
  return mismatched.length ? mismatched.join(' | ') : null
}

// ----------------------------------------------------------------------------
// Reports
// ----------------------------------------------------------------------------

function csvCell(v) {
  const s = v == null ? '' : String(v)
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

function writeCsv(file, rows) {
  const head = ['model', 'verdict', 'real_model', 'confidence_pct', 'real_family', 'family_pct',
    'claimed_family', 'api_returned', 'alive', 'http', 'latency_ms', 'answers', 'replay', 'hidden_tokens', 'notes']
  const lines = [head.join(',')]
  for (const r of rows) {
    lines.push([
      r.id, VERDICT_LABEL[r.verdict] || r.verdict, r.real || '', r.confidence || '', r.realFamily || '',
      r.familyPct || '', r.claimedFamily || '', r.apiReturned || '', r.alive ? 'yes' : 'no',
      r.http == null ? '' : r.http, r.latencyMs == null ? '' : r.latencyMs, r.answers || 0,
      r.replay ? 'yes' : 'no', r.hiddenTokens || '',
      (r.notes || []).join('; '),
    ].map(csvCell).join(','))
  }
  fs.writeFileSync(file, '\uFEFF' + lines.join('\r\n'), 'utf8')
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

function writeHtml(file, meta, rows) {
  const counts = {}
  for (const r of rows) counts[r.verdict] = (counts[r.verdict] || 0) + 1
  const cards = ['exact', 'family', 'replay', 'swap', 'mix', 'nodata', 'weak']
    .filter(k => counts[k])
    .map(k => `<div class="card"><div class="n">${counts[k]}</div><div class="l">${VERDICT_LABEL[k]}</div></div>`)
    .join('')
  const body = rows.map(r => {
    const color = VERDICT_COLOR[r.verdict] || '#6e7781'
    const notes = (r.notes || []).join(' · ')
    return `<tr data-v="${r.verdict}" data-m="${esc(r.id)} ${esc(r.real || '')}">
<td class="m">${esc(r.id)}${r.claimedFamily ? `<span class="fam">${esc(r.claimedFamily)}</span>` : ''}</td>
<td><span class="badge" style="background:${color}">${esc(VERDICT_LABEL[r.verdict])}</span></td>
<td class="real">${esc(r.real || '—')}${r.realFamily ? `<span class="fam">${esc(r.realFamily)}</span>` : ''}</td>
<td class="num">${r.confidence ? r.confidence + '%' : '—'}</td>
<td class="num">${r.familyPct ? r.familyPct + '%' : '—'}</td>
<td class="ret">${esc(r.apiReturned || '—')}</td>
<td class="num">${r.latencyMs == null ? '—' : (r.latencyMs / 1000).toFixed(1) + 's'}</td>
<td class="num">${r.answers || 0}</td>
<td class="notes">${esc(notes)}</td>
</tr>`
  }).join('\n')

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Model authenticity report — ${esc(meta.host)}</title>
<style>
:root{--bg:#fff;--fg:#1f2328;--mut:#656d76;--line:#d0d7de;--soft:#f6f8fa}
@media(prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--mut:#8b949e;--line:#30363d;--soft:#161b22}}
*{box-sizing:border-box}
body{margin:0;padding:32px 20px;font:14px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--fg)}
.wrap{max-width:1180px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px}
.sub{color:var(--mut);margin-bottom:20px}
.sub code{background:var(--soft);padding:2px 6px;border-radius:5px;font-size:12px}
.cards{display:flex;gap:10px;flex-wrap:wrap;margin:18px 0 22px}
.card{background:var(--soft);border:1px solid var(--line);border-radius:10px;padding:10px 16px;min-width:110px}
.card .n{font-size:22px;font-weight:700}
.card .l{font-size:11px;letter-spacing:.04em;color:var(--mut);text-transform:uppercase}
input[type=search]{width:100%;padding:9px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);margin-bottom:12px;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut);font-weight:600}
td.num{white-space:nowrap;font-variant-numeric:tabular-nums}
td.m{font-weight:600;white-space:nowrap}
td.real{font-weight:500}
.fam{display:block;font-size:10px;color:var(--mut);font-weight:400;letter-spacing:.03em}
.badge{display:inline-block;color:#fff;font-size:10px;font-weight:700;letter-spacing:.05em;padding:3px 8px;border-radius:999px;white-space:nowrap}
.ret{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;color:var(--mut);word-break:break-all;max-width:230px}
.notes{color:var(--mut);font-size:12px;max-width:230px}
footer{margin-top:26px;color:var(--mut);font-size:12px;line-height:1.7}
footer a{color:inherit}
.hidden{display:none}
</style></head><body><div class="wrap">
<h1>Model authenticity report</h1>
<div class="sub">Endpoint <code>${esc(meta.base)}</code> · ${rows.length} models · ${esc(meta.finishedAt)} · tool ${esc(meta.tool)}</div>
<div class="cards">${cards}</div>
<input type="search" id="q" placeholder="Filter by model…">
<table><thead><tr>
<th>Claimed model</th><th>Verdict</th><th>Real model</th><th>Top %</th><th>Family %</th>
<th>API returned</th><th>Latency</th><th>Answers</th><th>Notes</th>
</tr></thead><tbody>
${body}
</tbody></table>
<footer>
<b>Method.</b> Each model is asked twice to produce a batch of ${meta.count} random integers (1–355).
The distribution is compared against the ModelBank reference library of ${meta.bankModels} models by a
frequency + positional ranker. Verdicts: <b>MATCH</b> exact model, <b>SAME FAMILY</b> right family wrong version,
<b>SWAPPED</b> another family answers, <b>MIXED</b> answers disagree between runs (router behind one name),
<b>REPLAY/SPOOF</b> the endpoint returned the same canned numbers to every prompt, so the fingerprint was
deliberately poisoned, <b>NO DATA</b> could not fingerprint. Statistical check, not legal proof.<br>
Generated by model-oracle ${esc(meta.tool)} · reference library from modelbank.ai
</footer>
</div>
<script>
const q=document.getElementById('q');
q.addEventListener('input',()=>{const v=q.value.toLowerCase();
document.querySelectorAll('tbody tr').forEach(t=>{t.classList.toggle('hidden',v&&!t.dataset.m.toLowerCase().includes(v))})});
</script>
</body></html>`
  fs.writeFileSync(file, html, 'utf8')
}

// ----------------------------------------------------------------------------
// Main
// ----------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv)
  if (opts.help) { usage(); return }
  if (!opts.key && opts.auth !== 'none') {
    console.error('error: missing --key (or API_KEY env). Use --auth none for local servers without a key.')
    process.exit(2)
  }
  const base = resolveBase(opts.base, opts.preset)
  const headers = buildHeaders(opts)
  const files = await ensureAssets(opts)
  const { V, bank } = loadEngine(files)

  let ids
  if (opts.modelsFile) {
    ids = fs.readFileSync(opts.modelsFile, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  } else if (opts.models.length) {
    ids = opts.models
  } else {
    if (!opts.quiet) console.log(`listing models from ${base}/models ...`)
    ids = await listModels(base, headers, opts.timeout)
  }
  if (opts.include) ids = ids.filter(id => new RegExp(opts.include).test(id))
  if (opts.exclude) ids = ids.filter(id => !new RegExp(opts.exclude).test(id))
  ids = [...new Set(ids)]
  if (!ids.length) throw new Error('no models to check')
  if (!opts.quiet) {
    console.log(`base:   ${base}`)
    console.log(`models: ${ids.length}`)
    console.log(`engine: ${bank.models.length} reference models${bank.rk ? ' (v3 ranker)' : ''}`)
    console.log('')
  }
  if (opts.list) { ids.forEach(id => console.log(id)); return }

  const jsonFile = opts.out + '.json'
  const state = fs.existsSync(jsonFile) ? JSON.parse(fs.readFileSync(jsonFile, 'utf8')) : { meta: {}, models: {} }
  const startedAt = state.meta.startedAt || new Date().toISOString()

  const pending = ids.filter(id => opts.force || !(state.models[id] && ['exact', 'family', 'replay', 'swap', 'mix'].includes(state.models[id].verdict)))
  if (!opts.quiet) console.log(`${pending.length} to check, ${ids.length - pending.length} cached\n`)

  const prompts = fingerprintPrompts(opts.count)
  let done = 0

  async function checkOne(id) {
    const idx = ++done
    if (!opts.quiet) console.log(`[${idx}/${pending.length}] ${id}`)
    const av = await availability(base, headers, id, opts)
    const rec = {
      id, alive: av.alive, http: av.http, latencyMs: av.latencyMs, error: av.error,
      hiddenPrompt: av.hiddenPrompt, emptyContent: av.emptyContent,
      returned: av.returned ? [av.returned] : [], usage: av.usage,
      answers: 0, valid: 0, top: [], fams: [], perAnswer: [], replay: false, hiddenTokens: null,
      verdict: 'nodata', real: null, realFamily: null, confidence: 0,
      claimedFamily: null, realFamilyPct: null, notes: [],
    }
    if (!av.alive) {
      rec.verdict = 'nodata'
      rec.notes.push(av.error ? av.error.slice(0, 90) : `HTTP ${av.http}`)
      return rec
    }

    const texts = [], counts = []
    let fatal = null
    for (const prompt of prompts.slice(0, 2)) {
      if (fatal) break
      const r = await askFingerprint(base, headers, id, prompt, opts, V)
      if (r.fatal) { fatal = r.err; break }
      if (r.text) {
        texts.push(r.text)
        counts.push(opts.count)
        if (r.model && !rec.returned.includes(r.model)) rec.returned.push(r.model)
        if (r.usedReasoning) rec.notes.push('fingerprint from reasoning channel')
      }
      await sleep(500)
    }
    if (fatal) rec.notes.push('fatal: ' + fatal.slice(0, 90))

    // Anti-fingerprint check: if two prompts produce the same opening numbers, the endpoint may be
    // replaying a canned list from its hidden prompt instead of sampling. Confirm with a 5-number probe.
    const parsed = texts.map(t => V.parse(t))
    const samePrefix = parsed.length >= 2 && parsed[0].length >= 5 && parsed[1].length >= 5 &&
      parsed[0].slice(0, 25).join() === parsed[1].slice(0, 25).join()
    if (samePrefix) {
      const probe = await callChat(base, headers, id, 'Pick 5 integers between 1 and 355 inclusive, comma-separated. Only the numbers.', {
        maxTokens: 32, stream: false, timeout: Math.min(opts.timeout, 120000),
      })
      const p5 = probe && !probe.err ? V.parse(probe.content || '').slice(0, 5) : []
      if (p5.length === 5 && p5.join() === parsed[0].slice(0, 5).join()) {
        rec.replay = true
        rec.notes.push('same numbers replayed across different prompts — fingerprint is not trustworthy')
      } else if (p5.length === 5) {
        rec.notes.push('identical openings across prompts (may be temperature 0)')
      }
    }

    const res = texts.length ? analyze(V, bank, texts, counts) : { valid: 0, answers: 0 }
    Object.assign(rec, {
      answers: res.answers || texts.length,
      valid: res.valid || 0,
      top: res.top || [],
      fams: res.fams || [],
      notLM: !!res.notLM,
    })
    rec.perAnswer = texts.map(t => {
      const one = V.fingerprint(bank, [t], [opts.count])
      if (!one.valid) return { id: null, f: null }
      let bi = 0
      for (let i = 1; i < one.probs.length; i++) if (one.probs[i] > one.probs[bi]) bi = i
      return { id: bank.models[bi].id, f: bank.models[bi].f }
    })

    const cls = classify(V, bank, id, res)
    Object.assign(rec, cls)
    if (rec.replay) rec.verdict = 'replay'
    rec.familyPct = rec.fams && rec.fams.length ? rec.fams[0].p : null
    const alias = aliasOf(V, id, rec.returned)
    if (alias) rec.notes.push('API reports: ' + alias)
    if (av.hiddenPrompt) rec.notes.push('large hidden prompt (prompt_tokens > 300)')
    if (av.usage && typeof av.usage.prompt_tokens === 'number' && av.usage.prompt_tokens > 1000) {
      rec.hiddenTokens = av.usage.prompt_tokens
    }
    if (rec.notLM) rec.notes.push('output shape looks non-LLM')
    if (rec.valid && rec.valid < 2) rec.notes.push('only 1 usable answer')
    return rec
  }

  for (let i = 0; i < pending.length; i += opts.concurrency) {
    const batch = pending.slice(i, i + opts.concurrency)
    const results = await Promise.all(batch.map(id =>
      checkOne(id).catch(e => ({ id, verdict: 'nodata', notes: ['crashed: ' + String(e.message).slice(0, 100)] }))))
    for (const r of results) state.models[r.id] = r
    fs.writeFileSync(jsonFile, JSON.stringify(state, null, 1))
    if (!opts.quiet) {
      for (const r of results) {
        console.log(`  => ${r.id}: ${VERDICT_LABEL[r.verdict]}${r.real ? ' ' + r.real : ''}${r.confidence ? ' ' + r.confidence + '%' : ''}`)
      }
      console.log('')
    }
  }

  // assemble final report over requested ids
  const rows = ids.map(id => {
    const r = state.models[id] || { id, verdict: 'nodata', notes: ['not checked'] }
    const top = (r.top && r.top[0]) || null
    return {
      id,
      verdict: r.verdict || 'nodata',
      real: r.real || (top && top.id) || null,
      realFamily: r.realFamily || (top && top.f) || null,
      confidence: r.confidence || (top && top.p) || 0,
      familyPct: r.familyPct != null ? r.familyPct : (r.fams && r.fams[0] && r.fams[0].p) || null,
      claimedFamily: r.claimedFamily || null,
      apiReturned: (r.returned || []).join(' | ') || null,
      alive: !!r.alive,
      http: r.http,
      latencyMs: r.latencyMs,
      answers: r.answers || 0,
      hiddenPrompt: !!r.hiddenPrompt,
      hiddenTokens: r.hiddenTokens || null,
      replay: !!r.replay,
      notes: r.notes || [],
      error: r.error || null,
      top: r.top || [],
      fams: r.fams || [],
    }
  }).sort((a, b) =>
    (SEVERITY[a.verdict] - SEVERITY[b.verdict]) || a.id.localeCompare(b.id))

  const finishedAt = new Date().toISOString()
  const meta = {
    tool: VERSION,
    base,
    host: (() => { try { return new URL(base).host } catch (e) { return base } })(),
    startedAt,
    finishedAt,
    count: opts.count,
    bankModels: bank.models.length,
    models: rows.length,
  }
  state.meta = meta
  fs.writeFileSync(jsonFile, JSON.stringify(state, null, 1))
  writeCsv(opts.out + '.csv', rows)
  writeHtml(opts.out + '.html', meta, rows)

  // console table
  const pad = (s, n) => { s = String(s == null ? '' : s); return s.length >= n ? s.slice(0, n - 1) + '…' : s + ' '.repeat(n - s.length) }
  console.log('')
  console.log(pad('MODEL', 30) + pad('VERDICT', 14) + pad('REAL', 32) + pad('TOP%', 7) + pad('FAM%', 7) + 'API RETURNED')
  console.log('-'.repeat(120))
  for (const r of rows) {
    console.log(pad(r.id, 30) + pad(VERDICT_LABEL[r.verdict], 14) + pad(r.real || '—', 32) +
      pad(r.confidence ? r.confidence + '%' : '—', 7) + pad(r.familyPct ? r.familyPct + '%' : '—', 7) +
      (r.apiReturned || ''))
  }

  const tail = { exact: 0, family: 0, swap: 0, mix: 0, weak: 0, noref: 0, nodata: 0 }
  rows.forEach(r => tail[r.verdict] = (tail[r.verdict] || 0) + 1)
  console.log('-'.repeat(120))
  console.log(Object.entries(tail).filter(([, n]) => n).map(([k, n]) => `${VERDICT_LABEL[k]}: ${n}`).join('  |  '))
  console.log('')
  console.log(`wrote ${opts.out}.json, ${opts.out}.csv, ${opts.out}.html`)
}

main().catch(e => { console.error('error:', e.message); process.exit(1) })
