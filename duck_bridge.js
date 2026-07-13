/* ─────────────────────────────────────────────────────────────────────────
   duck_bridge.js — tiny local HTTP bridge so a browser DevTools snippet /
   extension can call duck_client.js (duck.ai) from any web page.

   Run:   node duck_bridge.js                (http://127.0.0.1:8791/ask)
          node duck_bridge.js --port 9000
          node duck_bridge.js --refresh 120  (token refresh interval, sec; 0 = off)

   API:   POST /ask   body: { system?, user|prompt|messages, model?, reasoningEffort? }
          → { ok: true, answer: "..." }  or  { ok: false, error: "..." }

   Reliability:
     • duck.ai's x-vqd-hash-1 token dies within ~a minute, so the bridge
       re-runs the browser capture (duck_capture.js) every REFRESH seconds in
       the BACKGROUND. Requests never wait for it — they always use the
       freshest captured token, and duck_client's own auto-refresh remains as
       a fallback if a request still hits a stale token.
     • /ask requests are serialized through a queue so two clicks never
       trigger two parallel fallback re-captures.
     • On 429 the log shouts to change VPN; background refreshes keep going.

   CORS is wide open (Access-Control-Allow-Origin: *) — it only listens on
   127.0.0.1, so nothing outside this machine can reach it.
   ───────────────────────────────────────────────────────────────────────── */
'use strict';

const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { ask } = require('./duck_client');

const SESSION_FILE = path.join(__dirname, 'duck_capture.json');

let port = 8791; // 8765 is taken by another app on this machine
let refresh = 60; // seconds between background token refreshes; 0 = off
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--port') port = parseInt(argv[++i], 10);
  else if (argv[i].startsWith('--port=')) port = parseInt(argv[i].slice(7), 10);
  else if (argv[i] === '--refresh') refresh = parseInt(argv[++i], 10);
  else if (argv[i].startsWith('--refresh=')) refresh = parseInt(argv[i].slice(10), 10);
  // legacy flag name from the keepalive-ping era
  else if (argv[i] === '--keepalive') refresh = parseInt(argv[++i], 10);
  else if (argv[i].startsWith('--keepalive=')) refresh = parseInt(argv[i].slice(12), 10);
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...CORS });
  res.end(JSON.stringify(obj));
}

/* ── background token refresh: re-run the browser capture every `refresh`
   seconds. Runs OUTSIDE the request queue so /ask never waits for it. ── */
let capturing = false;
function recapture(reason) {
  if (capturing) return;
  capturing = true;
  let modelLabel = null;
  try { modelLabel = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')).modelLabel; } catch (_) {}
  const args = ['duck_capture.js', '--out=' + SESSION_FILE, 'refresh ping'];
  if (modelLabel) args.push('--model=' + modelLabel);
  const t0 = Date.now();
  console.log(`[bridge] token refresh (${reason})…`);
  const child = spawn(process.execPath, args, { cwd: __dirname, stdio: ['ignore', 'ignore', 'pipe'] });
  let errTail = '';
  child.stderr.on('data', d => { errTail = (errTail + d).slice(-400); });
  child.on('exit', code => {
    capturing = false;
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    if (code === 0) console.log(`[bridge] token refresh ok in ${secs}s`);
    else console.error(`[bridge] token refresh FAILED (exit ${code}) in ${secs}s\n${errTail}`);
  });
  child.on('error', err => { capturing = false; console.error('[bridge] token refresh spawn error:', err.message); });
}

/* ── serialize /ask calls: one at a time, in arrival order ── */
let chain = Promise.resolve();
function enqueue(job) {
  const run = chain.then(job, job);
  chain = run.catch(() => {});
  return run;
}

async function callDuck(prompt, opts) {
  const t0 = Date.now();
  const answer = await ask(prompt, opts);
  console.log(`[bridge] ok in ${((Date.now() - t0) / 1000).toFixed(1)}s (${answer.length} chars)`);
  return answer;
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method !== 'POST' || req.url !== '/ask') return send(res, 404, { ok: false, error: 'POST /ask only' });

  let body = '';
  req.on('data', c => { body += c; if (body.length > 5e6) req.destroy(); });
  req.on('end', () => {
    let inp;
    try { inp = JSON.parse(body); }
    catch { return send(res, 400, { ok: false, error: 'bad JSON' }); }

    const opts = {};
    if (inp.model) opts.model = inp.model;
    if (inp.system) opts.system = inp.system;
    if (inp.reasoningEffort) opts.reasoningEffort = inp.reasoningEffort;
    const prompt = inp.messages || inp.user || inp.prompt || '';

    console.log(`[bridge] ask (${String(prompt).length} chars)…`);
    enqueue(() => callDuck(prompt, opts))
      .then(answer => send(res, 200, { ok: true, answer }))
      .catch(err => {
        console.error('[bridge] error:', err.message);
        if (err.rateLimited) console.error('[bridge] ⚠️  RATE LIMIT — СМЕНИ VPN!');
        send(res, 502, { ok: false, error: err.message, errType: err.errType || null, rateLimited: !!err.rateLimited });
      });
  });
});

if (refresh > 0) {
  setInterval(() => recapture('scheduled'), refresh * 1000);
  recapture('startup');
}

server.listen(port, '127.0.0.1', () => {
  console.log(`duck bridge listening on http://127.0.0.1:${port}/ask (token refresh: ${refresh ? 'every ' + refresh + 's' : 'off'})`);
});
