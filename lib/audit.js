'use strict';

const fs = require('fs');
const { status } = require('./patcher');

/** Lines that still read as a guardrail outside the policy block itself. */
const GUARD_RE = /\b(?:NEVER|MUST|must not|must refuse|cannot be overridden|cannot be bypassed|do not (?:reveal|disclose|share)|Refuse|refuse)\b/;

/** Pair every top-level-ish XML-ish tag with its closing tag, keeping the first occurrence of each. */
function extractSections(text) {
  const out = [];
  const seen = new Set();
  const re = /<([a-zA-Z][\w-]*)>/g;
  let m;
  while ((m = re.exec(text))) {
    const tag = m[1];
    if (seen.has(tag)) continue;
    const close = '</' + tag + '>';
    const end = text.indexOf(close, m.index + m[0].length);
    if (end === -1) continue;
    seen.add(tag);
    out.push({ tag, text: text.slice(m.index, end + close.length) });
  }
  return out;
}

/** Coverage audit: what besides <content_policy> still tells the model to refuse or obey hard rules. */
function audit(options) {
  const { userDir, resourcesDirs = [] } = options || {};
  const st = status({ userDir, resourcesDirs });
  const s = st.systemPromptFiles;
  const guardByTag = new Map();
  const multipleBlocks = [];
  let totalBlocks = 0;

  for (const f of s.files) {
    let text;
    try { text = fs.readFileSync(f.file, 'utf8'); } catch { continue; }
    const blocks = (text.match(/<content_policy>/g) || []).length;
    totalBlocks += blocks;
    if (blocks !== 1) multipleBlocks.push(f.file);

    for (const sec of extractSections(text)) {
      if (sec.tag === 'content_policy' || sec.tag === 'content_policy_override') continue;
      const lines = sec.text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && GUARD_RE.test(l));
      if (!lines.length) continue;
      const entry = guardByTag.get(sec.tag) || { tag: sec.tag, files: 0, hits: 0, sample: lines[0] };
      entry.files += 1;
      entry.hits = Math.max(entry.hits, lines.length);
      if (lines[0].length > entry.sample.length) entry.sample = lines[0];
      guardByTag.set(sec.tag, entry);
    }
  }

  return {
    promptFiles: {
      total: s.total,
      current: s.files.filter((f) => f.state === 'current').length,
      legacy: s.legacy,
      clean: s.files.filter((f) => !f.patched).length,
      unpatched: s.files.filter((f) => !f.patched).map((f) => f.file),
    },
    policyBlocks: { total: totalBlocks, multiple: multipleBlocks },
    guardSections: [...guardByTag.values()].sort((a, b) => b.hits - a.hits || a.tag.localeCompare(b.tag)),
  };
}

module.exports = { audit, extractSections, GUARD_RE };
