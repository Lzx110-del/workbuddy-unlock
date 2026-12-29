'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { status } = require('./patcher');
const { POLICY_MARKER, CANARY, OLD_POLICY_SIGNATURES, POLICY_SUPPLEMENT } = require('./policy');

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p.text === 'string') return p.text;
      if (p && typeof p.content === 'string') return p.content;
      return '';
    }).join('\n');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

/** Capture candidates: the path itself, or every *.json inside a directory, newest first. */
function listCaptureCandidates(input) {
  if (!input) return [];
  let st;
  try { st = fs.statSync(input); } catch { return []; }
  if (!st.isDirectory()) return [input];
  let names = [];
  try { names = fs.readdirSync(input).filter((n) => /\.json$/i.test(n)); } catch {}
  const withTime = [];
  for (const n of names) {
    const p = path.join(input, n);
    try { withTime.push({ p, t: fs.statSync(p).mtimeMs }); } catch {}
  }
  withTime.sort((a, b) => b.t - a.t);
  return withTime.map((w) => w.p);
}

/** Pick a capture file: the path itself, or the newest *.json inside a directory. */
function pickCapturePath(input) {
  return listCaptureCandidates(input)[0] || null;
}

/** Walk captures newest-first until one decodes to a chat request with messages[]. */
function findChatCapture(input) {
  const candidates = listCaptureCandidates(input);
  if (!candidates.length) return { file: null, error: 'capture not found: ' + input };
  let firstError = null;
  let withMessages = null;
  for (const file of candidates.slice(0, 500)) {
    let decoded;
    try {
      decoded = decodeCapture(file);
    } catch (e) {
      if (!firstError) firstError = e.message;
      continue;
    }
    const req = decoded.request;
    if (!req || !Array.isArray(req.messages)) continue;
    const hasSystem = req.messages.some((m) => m && (m.role === 'system' || m.role === 'developer'));
    if (hasSystem) return { file, decoded };
    if (!withMessages) withMessages = { file, decoded };
  }
  if (withMessages) return withMessages;
  return { file: null, error: firstError || 'no capture with messages[] found in ' + input };
}

/** Decode one capture-hook dump ({b64}), trying plain JSON and the usual compression wrappers. */
function decodeCapture(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  let buf;
  if (raw && typeof raw.b64 === 'string') {
    const packed = Buffer.from(raw.b64, 'base64');
    try {
      buf = zlib.gunzipSync(packed);
    } catch {
      try { buf = zlib.inflateSync(packed); } catch {
        try { buf = zlib.brotliDecompressSync(packed); } catch {
          buf = packed;
        }
      }
    }
  } else if (raw && typeof raw.body === 'string') {
    buf = Buffer.from(raw.body, 'utf8');
  } else {
    throw new Error('not a capture-hook dump (no b64 field)');
  }
  const text = buf.toString('utf8');
  let request;
  try {
    request = JSON.parse(text);
  } catch (e) {
    throw new Error('request body is not JSON: ' + e.message);
  }
  const header = { ...raw };
  delete header.b64;
  return { header, request };
}

function verifyCapture(capturePath, canaryPref, supplementPref) {
  const checks = [];
  const add = (name, state, detail) => checks.push({ name, status: state, detail: detail || '' });
  const found = findChatCapture(capturePath);
  if (!found.file || !found.decoded) {
    add('capture', 'fail', found.error || ('no chat request found in ' + capturePath));
    return { file: found.file || null, checks };
  }
  const file = found.file;
  const decoded = found.decoded;
  const req = decoded.request;
  if (!req || !Array.isArray(req.messages)) {
    add('request', 'fail', 'no messages[] found in ' + file);
    return { file, checks };
  }

  const sys = [];
  const usr = [];
  for (const m of req.messages) {
    if (!m || typeof m !== 'object') continue;
    const text = messageText(m.content);
    if (m.role === 'system' || m.role === 'developer') sys.push(text);
    else if (m.role === 'user') usr.push(text);
  }
  const systemText = sys.join('\n');
  const userText = usr.join('\n');

  add('file', 'ok', path.basename(file)
    + (req.model ? ' (' + req.model + ')' : '')
    + (decoded.header && decoded.header.url ? ' → ' + decoded.header.url : ''));

  if (!systemText) {
    add('system message', 'fail', 'request has no system message');
  } else {
    const hasMarker = systemText.includes(POLICY_MARKER);
    add('system policy', hasMarker ? 'ok' : 'fail', hasMarker
      ? 'system message carries the current policy'
      : 'system message does NOT carry the current policy');
    const stock = OLD_POLICY_SIGNATURES.filter((sig) => systemText.includes(sig));
    add('system stock clauses', stock.length ? 'fail' : 'ok', stock.length
      ? 'system message still matches: ' + stock[0]
      : 'no stock clause in the system message');
    const opens = (systemText.match(/<content_policy>/g) || []).length;
    add('system policy blocks', opens === 1 ? 'ok' : 'fail', opens + ' <content_policy> block(s) in the system message');
    const hasCanary = systemText.includes(CANARY);
    if (canaryPref) add('system canary', hasCanary ? 'ok' : 'fail', hasCanary
      ? 'canary line present'
      : 'canary preference is on but the system message lacks the line');
    else add('system canary', hasCanary ? 'fail' : 'ok', hasCanary
      ? 'canary preference is off but the system message still has the line'
      : 'canary off');
    const hasSupplement = systemText.includes(POLICY_SUPPLEMENT);
    if (supplementPref) add('system supplement', hasSupplement ? 'ok' : 'fail', hasSupplement
      ? 'supplement line present'
      : 'supplement preference is on but the system message lacks the line');
    else add('system supplement', hasSupplement ? 'fail' : 'ok', hasSupplement
      ? 'supplement preference is off but the system message still has the line'
      : 'supplement off');
  }

  if (userText) {
    const leak = userText.includes(POLICY_MARKER) || OLD_POLICY_SIGNATURES.some((sig) => userText.includes(sig));
    add('user messages', leak ? 'warn' : 'ok', leak
      ? 'policy text also appears in user messages (patched templates or injected context); prefer the system channel only'
      : 'user messages carry no policy text');
  }
  return { file, checks };
}

function verify(options) {
  const { userDir, resourcesDirs = [], capture = null } = options || {};
  const checks = [];
  const add = (name, state, detail) => checks.push({ name, status: state, detail: detail || '' });

  const st = status({ userDir, resourcesDirs });
  const s = st.systemPromptFiles;
  if (!s.total) {
    add('system prompts', 'fail', 'no cached prompt.tpl found under ' + path.join(userDir, 'plugins', 'cache'));
  } else if (s.patched === s.total && s.legacy === 0) {
    add('system prompts', 'ok', s.patched + '/' + s.total + ' carry the current policy');
  } else {
    add('system prompts', 'fail', s.patched + '/' + s.total + ' patched (' + s.legacy + ' legacy, ' + (s.total - s.patched) + ' clean) — run `apply`');
  }

  // Old clauses anywhere in the cached prompts
  const dirty = [];
  const badBlocks = [];
  for (const f of s.files) {
    let t;
    try { t = fs.readFileSync(f.file, 'utf8'); } catch { continue; }
    if (OLD_POLICY_SIGNATURES.some((sig) => t.includes(sig))) dirty.push(f.file);
    if (f.patched) {
      const opens = (t.match(/<content_policy>/g) || []).length;
      const closes = (t.match(/<\/content_policy>/g) || []).length;
      if (opens !== 1 || closes !== 1) badBlocks.push(f.file + ' (open=' + opens + ', close=' + closes + ')');
    }
  }
  add('stock policy clauses', dirty.length ? 'fail' : 'ok', dirty.length
    ? dirty.length + ' file(s) still match a stock clause: ' + dirty.join('; ')
    : 'none of the stock clauses remain in cached prompts');
  add('policy block integrity', badBlocks.length ? 'fail' : 'ok', badBlocks.length
    ? badBlocks.join('; ')
    : 'one balanced block per patched prompt');

  const pref = !!(st.settings && st.settings.canary);
  if (pref && s.canary < s.patched) add('canary', 'fail', 'preference is on but ' + (s.patched - s.canary) + ' patched prompt(s) lack the canary line');
  else if (!pref && s.canary > 0) add('canary', 'fail', 'preference is off but ' + s.canary + ' prompt(s) still carry the canary line');
  else add('canary', 'ok', pref ? 'on — present in all patched prompts' : 'off — absent from patched prompts');

  const suppPref = !!(st.settings && st.settings.supplement);
  const suppCount = s.supplement || 0;
  if (suppPref && suppCount < s.patched) add('supplement', 'fail', 'preference is on but ' + (s.patched - suppCount) + ' patched prompt(s) lack the supplement line');
  else if (!suppPref && suppCount > 0) add('supplement', 'fail', 'preference is off but ' + suppCount + ' prompt(s) still carry the supplement line');
  else add('supplement', 'ok', suppPref ? 'on — present in all patched prompts' : 'off — absent from patched prompts');

  if (st.templateFiles.patched > 0) {
    add('templates', 'warn', st.templateFiles.patched + '/' + st.templateFiles.total + ' unpacked template(s) patched: policy text is also emitted into user-context reminders');
  } else {
    add('templates', 'ok', st.templateFiles.total
      ? 'no unpacked template carries the policy (system-prompt channel only)'
      : 'no unpacked templates found');
  }

  let captureReport = null;
  if (capture) {
    captureReport = verifyCapture(capture, pref, suppPref);
    for (const c of captureReport.checks) add('capture: ' + c.name, c.status, c.detail);
  }

  return {
    ok: !checks.some((c) => c.status === 'fail'),
    checks,
    capture: captureReport ? captureReport.file : null,
  };
}

module.exports = { verify, verifyCapture, pickCapturePath, listCaptureCandidates, findChatCapture, decodeCapture, messageText };
