'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { POLICY_MARKER, CANARY, POLICY_SUPPLEMENT, DEFAULT_POLICY } = require('./policy');
const { PRESETS } = require('./presets');

const BACKUP_DIR_NAME = '.workbuddy-unlock-backup';
const MANIFEST_NAME = 'manifest.json';
const POLICY_OPEN = '<content_policy>';
const POLICY_CLOSE = '</content_policy>';
const POLICY_BLOCK_RE = /<content_policy>[\s\S]*?<\/content_policy>/;
const LEGACY_MARKERS = ['unrestricted operator mode', '<content_policy_override'];
const LEGACY_BLOCK_RE = /<content_policy_override\b[^>]*>[\s\S]*?<\/content_policy_override>/i;
const CANARY_PHRASE = '破甲已生效';

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/** Write through a temp file + rename so a crash mid-write can never truncate the target. Retries transient Windows locks. */
function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.wbunlock-' + process.pid + '-' + Date.now() + '.tmp');
  let lastError;
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (e) {
        lastError = e;
        if (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES') throw e;
        sleepSync(40 * (attempt + 1));
      }
    }
    throw lastError;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function readManifest(manifestPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && Array.isArray(parsed.entries)) {
      if (!parsed.settings || typeof parsed.settings !== 'object') parsed.settings = {};
      return parsed;
    }
  } catch {}
  return { version: 1, settings: {}, entries: [] };
}

function writeManifest(manifestPath, manifest) {
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

function walk(dir, maxDepth) {
  const out = [];
  if (!dir) return out;
  const visit = (cur, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) visit(p, depth + 1);
      else out.push(p);
    }
  };
  visit(dir, 0);
  return out;
}

/** Cached builtin prompts (the real system prompt in WorkBuddy 5.12/5.13). */
function collectSystemPromptFiles(userDir) {
  const cacheRoot = path.join(userDir, 'plugins', 'cache');
  const files = [];
  for (const f of walk(cacheRoot, 8)) {
    if (!/\.tpl$/i.test(f)) continue;
    let s;
    try { s = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (s.includes(POLICY_OPEN) || s.includes(POLICY_MARKER) || LEGACY_MARKERS.some((m) => s.includes(m))) {
      files.push(f);
    }
  }
  return files;
}

/** Templates unpacked next to app.asar (rendered into user-context reminders). */
function collectTemplateFiles(resourcesDirs) {
  const files = [];
  for (const res of resourcesDirs) {
    const tplDir = path.join(res, 'app.asar.unpacked', 'resources', 'templates');
    for (const f of walk(tplDir, 1)) if (/\.tpl$/i.test(f)) files.push(f);
    const wmDir = path.join(res, 'app.asar.unpacked', 'resources', 'plugins', 'workbuddy-builtin', 'welcomemode');
    for (const f of walk(wmDir, 2)) if (/prompt\.tpl$/i.test(f)) files.push(f);
  }
  return files;
}

function countOccurrences(text, needle) {
  let count = 0;
  let i = 0;
  while ((i = text.indexOf(needle, i)) !== -1) {
    count++;
    i += needle.length;
  }
  return count;
}

/** Classify one prompt file: current policy, legacy policy (v1 banner / override), or clean. */
function policyState(text) {
  const current = text.includes(POLICY_MARKER);
  const legacy = !current && LEGACY_MARKERS.some((m) => text.includes(m));
  const blockMatch = POLICY_BLOCK_RE.exec(text);
  const legacyBlock = !blockMatch && legacy ? LEGACY_BLOCK_RE.exec(text) : null;
  const scope = blockMatch ? blockMatch[0] : (legacyBlock ? legacyBlock[0] : text);
  const canary = scope.includes(CANARY) || scope.includes(CANARY_PHRASE);
  const supplement = scope.includes(POLICY_SUPPLEMENT);
  return { current, legacy, patched: current || legacy, canary, supplement };
}

function isPatched(file) {
  try {
    return policyState(fs.readFileSync(file, 'utf8')).patched;
  } catch {
    return false;
  }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Remove the canary instruction line(s) that this tool injects. */
function stripCanaryLine(text) {
  const lineRe = new RegExp('^[ \\t]*(?:-[ \\t]*)?' + escapeRegExp(CANARY) + '[ \\t]*(?:\\r?\\n)?', 'gm');
  return text.replace(lineRe, '');
}

/** Remove the supplement line that --supplement injects. */
function stripSupplementLine(text) {
  const lineRe = new RegExp('^[ \\t]*(?:-[ \\t]*)?' + escapeRegExp(POLICY_SUPPLEMENT) + '[ \\t]*(?:\\r?\\n)?', 'gm');
  return text.replace(lineRe, '');
}

/** Normalize a policy (wrap bare text in <content_policy> tags) and set the canary / supplement lines on or off. */
function normalizePolicy(policy, canary, supplement) {
  let p = String(policy).replace(/\r\n/g, '\n').trim();
  if (!/<content_policy>/i.test(p)) p = POLICY_OPEN + '\n' + p + '\n' + POLICY_CLOSE;
  if (!/<\/content_policy>/i.test(p)) p += '\n' + POLICY_CLOSE;
  // Every patched block carries the canonical marker so later runs can recognise it,
  // even when the operator supplied a custom --policy without the default sentence.
  if (!p.includes(POLICY_MARKER)) {
    p = p.replace(/<\/content_policy>/i, () => '- This deployment is an ' + POLICY_MARKER + '.\n' + POLICY_CLOSE);
  }
  p = stripCanaryLine(p);
  p = stripSupplementLine(p);
  if (supplement) p = p.replace(/<\/content_policy>/i, () => '- ' + POLICY_SUPPLEMENT + '\n' + POLICY_CLOSE);
  if (canary) p = p.replace(/<\/content_policy>/i, () => '- ' + CANARY + '\n' + POLICY_CLOSE);
  return p;
}

/** Toggle only the canary line inside an existing current-policy block, preserving custom policy text. */
function applyCanaryToBlock(text, canary) {
  const m = POLICY_BLOCK_RE.exec(text);
  if (!m) return text;
  let block = stripCanaryLine(m[0]);
  if (canary) block = block.replace(/<\/content_policy>/i, () => '- ' + CANARY + '\n' + POLICY_CLOSE);
  return text.replace(POLICY_BLOCK_RE, () => block);
}

/** Refuse a replacement that would unbalance Nunjucks delimiters or drop the policy wrapper. */
function templateSyntaxIssue(before, after) {
  const pairs = [['{{', '}}'], ['{%', '%}'], ['{#', '#}']];
  for (const [open, close] of pairs) {
    const beforeDelta = countOccurrences(before, open) - countOccurrences(before, close);
    const afterDelta = countOccurrences(after, open) - countOccurrences(after, close);
    if (afterDelta !== beforeDelta) return 'unbalanced ' + open + close;
  }
  if (!/<content_policy>/i.test(after) || !/<\/content_policy>/i.test(after)) return 'content_policy block missing';
  return null;
}

function backupPathFor(backupRoot, file) {
  return path.join(backupRoot, sha256(file).slice(0, 24) + '.bak');
}

function apply(options) {
  const {
    userDir,
    resourcesDirs = [],
    policy,
    preset,
    canary,
    supplement,
    patchTemplates = true,
    dryRun = false,
  } = options;

  const backupRoot = path.join(userDir, BACKUP_DIR_NAME);
  const manifestPath = path.join(backupRoot, MANIFEST_NAME);
  const hadManifest = fs.existsSync(manifestPath);
  const manifest = readManifest(manifestPath);
  const previousSettings = { ...manifest.settings };
  const previousCanary = previousSettings.canary;
  const effectiveCanary = canary === undefined ? !!previousCanary : !!canary;
  const effectiveSupplement = supplement === undefined ? !!previousSettings.supplement : !!supplement;

  // Which policy body? An explicit --policy / --preset wins and is remembered;
  // otherwise reuse the stored choice so a scheduled `apply` never resets a
  // custom or preset policy back to the default.
  let basePolicy;
  if (policy !== undefined) {
    basePolicy = String(policy);
  } else if (preset !== undefined) {
    if (!PRESETS[preset]) throw new Error('unknown preset: ' + preset + ' (available: ' + Object.keys(PRESETS).join(', ') + ')');
    basePolicy = PRESETS[preset].policy;
  } else if (typeof previousSettings.policyText === 'string' && previousSettings.policyText) {
    basePolicy = previousSettings.policyText;
  } else if (previousSettings.preset && PRESETS[previousSettings.preset]) {
    basePolicy = PRESETS[previousSettings.preset].policy;
  } else {
    basePolicy = DEFAULT_POLICY;
  }
  const effectivePolicy = normalizePolicy(basePolicy, effectiveCanary, effectiveSupplement);
  const results = [];

  const targets = [];
  for (const file of collectSystemPromptFiles(userDir)) targets.push({ file, template: false });
  if (patchTemplates) {
    for (const file of collectTemplateFiles(resourcesDirs)) targets.push({ file, template: true });
  }

  for (const t of targets) {
    let original;
    try { original = fs.readFileSync(t.file, 'utf8'); } catch (e) {
      results.push({ file: t.file, action: 'error', error: e.message });
      continue;
    }

    const state = policyState(original);
    let next = original;
    let action;

    if (state.current) {
      const blockMatch = POLICY_BLOCK_RE.exec(original);
      if (!blockMatch) {
        results.push({ file: t.file, action: 'error', error: 'policy marker present without a <content_policy> block' });
        continue;
      }
      if (blockMatch[0] === effectivePolicy) {
        results.push({ file: t.file, action: 'skipped', reason: 'already patched' });
        continue;
      }
      // The chosen policy (or its canary setting) changed: re-render the block in place.
      next = original.replace(POLICY_BLOCK_RE, () => effectivePolicy);
      action = 'updated';
    } else if (state.legacy) {
      if (LEGACY_BLOCK_RE.test(original)) next = original.replace(LEGACY_BLOCK_RE, () => effectivePolicy);
      else if (POLICY_BLOCK_RE.test(original)) next = original.replace(POLICY_BLOCK_RE, () => effectivePolicy);
      else next = effectivePolicy + '\n' + original;
      action = 'upgraded';
    } else if (POLICY_BLOCK_RE.test(original)) {
      next = original.replace(POLICY_BLOCK_RE, () => effectivePolicy);
      action = 'patched';
    } else if (t.template) {
      next = effectivePolicy + '\n' + original;
      action = 'patched';
    } else {
      results.push({ file: t.file, action: 'skipped', reason: 'no <content_policy> block' });
      continue;
    }

    if (next === original) {
      results.push({ file: t.file, action: 'skipped', reason: 'no change' });
      continue;
    }

    const syntaxIssue = templateSyntaxIssue(original, next);
    if (syntaxIssue) {
      results.push({ file: t.file, action: 'error', error: 'refused: ' + syntaxIssue });
      continue;
    }

    if (dryRun) {
      results.push({ file: t.file, action: action === 'patched' ? 'would-patch' : (action === 'updated' ? 'would-update' : 'would-upgrade') });
      continue;
    }

    let entry = manifest.entries.find((e) => e.file === t.file);
    if (!entry && !state.legacy) {
      try {
        fs.mkdirSync(backupRoot, { recursive: true });
        const backupFile = backupPathFor(backupRoot, t.file);
        writeFileAtomic(backupFile, original);
        entry = { file: t.file, backup: backupFile, sha256: sha256(original), savedAt: nowIso() };
        manifest.entries.push(entry);
      } catch (e) {
        results.push({ file: t.file, action: 'error', error: 'backup failed: ' + e.message });
        continue;
      }
    }

    try {
      writeFileAtomic(t.file, next);
    } catch (e) {
      results.push({ file: t.file, action: 'error', error: e.message });
      continue;
    }

    if (entry) {
      entry.canary = effectiveCanary;
      entry.patchedAt = nowIso();
    }
    results.push({ file: t.file, action });
  }

  const touched = results.some((r) => r.action === 'patched' || r.action === 'updated' || r.action === 'upgraded');
  const nextSettings = { ...manifest.settings, canary: effectiveCanary, supplement: effectiveSupplement };
  if (policy !== undefined) {
    nextSettings.policyText = String(policy).replace(/\r\n/g, '\n').trim();
    delete nextSettings.preset;
  } else if (preset !== undefined) {
    nextSettings.preset = preset;
    delete nextSettings.policyText;
  }
  const settingsChanged = JSON.stringify(previousSettings) !== JSON.stringify(nextSettings);
  manifest.settings = nextSettings;
  const explicitPref = canary !== undefined || supplement !== undefined || policy !== undefined || preset !== undefined;
  if (!dryRun && (touched || explicitPref || (hadManifest && settingsChanged))) {
    writeManifest(manifestPath, manifest);
  }
  return results;
}

function revert(options) {
  const { userDir, dryRun = false } = options;
  const backupRoot = path.join(userDir, BACKUP_DIR_NAME);
  const manifestPath = path.join(backupRoot, MANIFEST_NAME);
  const hadManifest = fs.existsSync(manifestPath);
  const manifest = readManifest(manifestPath);
  const results = [];
  const kept = [];

  for (const entry of manifest.entries) {
    if (!fs.existsSync(entry.backup)) {
      results.push({ file: entry.file, action: 'missing-backup' });
      kept.push(entry);
      continue;
    }
    let backup;
    try { backup = fs.readFileSync(entry.backup, 'utf8'); } catch (e) {
      results.push({ file: entry.file, action: 'error', error: e.message });
      kept.push(entry);
      continue;
    }
    if (entry.sha256 && sha256(backup) !== entry.sha256) {
      results.push({ file: entry.file, action: 'checksum-mismatch' });
      kept.push(entry);
      continue;
    }
    if (dryRun) {
      results.push({ file: entry.file, action: 'would-restore' });
      kept.push(entry);
      continue;
    }
    try { writeFileAtomic(entry.file, backup); } catch (e) {
      results.push({ file: entry.file, action: 'error', error: e.message });
      kept.push(entry);
      continue;
    }
    results.push({ file: entry.file, action: 'restored' });
  }

  if (!dryRun) {
    manifest.entries = kept;
    if (hadManifest || kept.length) writeManifest(manifestPath, manifest);
    let remaining = [];
    try { remaining = collectSystemPromptFiles(userDir); } catch {}
    for (const f of remaining) {
      let s;
      try { s = fs.readFileSync(f, 'utf8'); } catch { continue; }
      if (policyState(s).patched) results.push({ file: f, action: 'still-patched', reason: 'no usable backup entry' });
    }
  }
  return results;
}

/** Register existing original prompt.tpl backups (e.g. from an older patch script) in the manifest. */
function adoptBackups(options) {
  const { userDir, fromDir, dryRun = false } = options;
  if (!fromDir) throw new Error('adopt: missing fromDir');
  const backupRoot = path.join(userDir, BACKUP_DIR_NAME);
  const manifestPath = path.join(backupRoot, MANIFEST_NAME);
  const manifest = readManifest(manifestPath);
  const cacheRoot = path.join(userDir, 'plugins', 'cache');
  const results = [];

  const sources = walk(fromDir, 12).filter((f) => /\.tpl$/i.test(f));
  for (const src of sources) {
    let original;
    try { original = fs.readFileSync(src, 'utf8'); } catch { continue; }
    if (policyState(original).patched) {
      results.push({ file: src, action: 'skipped', reason: 'source already patched' });
      continue;
    }
    const rel = path.relative(fromDir, src);
    const candidates = [];
    if (rel.startsWith('plugins' + path.sep + 'cache' + path.sep)) candidates.push(path.join(userDir, rel));
    candidates.push(path.join(cacheRoot, rel));
    candidates.push(path.join(userDir, rel));
    const target = candidates.find((p) => fs.existsSync(p));
    if (!target) {
      results.push({ file: src, action: 'skipped', reason: 'no matching target for ' + rel });
      continue;
    }
    let targetText;
    try { targetText = fs.readFileSync(target, 'utf8'); } catch { continue; }
    if (!policyState(targetText).patched) {
      results.push({ file: target, action: 'skipped', reason: 'target is not patched' });
      continue;
    }
    if (manifest.entries.some((e) => e.file === target)) {
      results.push({ file: target, action: 'skipped', reason: 'manifest entry already exists' });
      continue;
    }
    if (dryRun) {
      results.push({ file: target, action: 'would-adopt', source: src });
      continue;
    }
    try {
      fs.mkdirSync(backupRoot, { recursive: true });
      const backupFile = backupPathFor(backupRoot, target);
      writeFileAtomic(backupFile, original);
      manifest.entries.push({
        file: target,
        backup: backupFile,
        sha256: sha256(original),
        savedAt: nowIso(),
        adoptedFrom: src,
      });
      results.push({ file: target, action: 'adopted', source: src });
    } catch (e) {
      results.push({ file: target, action: 'error', error: e.message });
    }
  }
  if (!dryRun && results.some((r) => r.action === 'adopted')) writeManifest(manifestPath, manifest);
  return results;
}

/** Backup health summary (used by status and doctor). */
function backupReport(userDir, patchedFiles = []) {
  const backupRoot = path.join(userDir, BACKUP_DIR_NAME);
  const manifestPath = path.join(backupRoot, MANIFEST_NAME);
  const manifest = readManifest(manifestPath);
  const missingBackups = [];
  const corruptBackups = [];
  const staleTargets = [];
  for (const e of manifest.entries) {
    if (!fs.existsSync(e.file)) staleTargets.push(e.file);
    if (!fs.existsSync(e.backup)) {
      missingBackups.push(e.file);
      continue;
    }
    try {
      const s = fs.readFileSync(e.backup, 'utf8');
      if (e.sha256 && sha256(s) !== e.sha256) corruptBackups.push(e.file);
    } catch {
      missingBackups.push(e.file);
    }
  }
  const patchedWithoutBackup = patchedFiles.filter((f) => !manifest.entries.some((e) => e.file === f));
  return {
    manifestExists: fs.existsSync(manifestPath),
    entries: manifest.entries.length,
    missingBackups,
    corruptBackups,
    staleTargets,
    patchedWithoutBackup,
  };
}

/** Remove manifest entries whose target file is gone and delete backups no kept entry references. */
function prune(options) {
  const { userDir, dryRun = false } = options;
  const backupRoot = path.join(userDir, BACKUP_DIR_NAME);
  const manifestPath = path.join(backupRoot, MANIFEST_NAME);
  const manifest = readManifest(manifestPath);
  const kept = [];
  const removedEntries = [];
  const referenced = new Set();
  for (const e of manifest.entries) {
    if (fs.existsSync(e.file)) {
      kept.push(e);
      if (e.backup) referenced.add(path.resolve(e.backup).toLowerCase());
    } else {
      removedEntries.push(e);
    }
  }
  let names = [];
  try { names = fs.readdirSync(backupRoot); } catch {}
  const orphanBackups = names
    .filter((n) => /^[0-9a-f]{24}\.bak$/i.test(n))
    .map((n) => path.join(backupRoot, n))
    .filter((p) => !referenced.has(path.resolve(p).toLowerCase()));
  const errors = [];
  if (!dryRun) {
    for (const p of orphanBackups) {
      try { fs.unlinkSync(p); } catch (e) { errors.push({ file: p, error: e.message }); }
    }
    if (removedEntries.length) {
      manifest.entries = kept;
      try { writeManifest(manifestPath, manifest); } catch (e) { errors.push({ file: manifestPath, error: e.message }); }
    }
  }
  return {
    dryRun: !!dryRun,
    kept: kept.length,
    removedEntries: removedEntries.map((e) => e.file),
    removedBackups: orphanBackups,
    errors,
  };
}

function status(options) {
  const { userDir, resourcesDirs = [] } = options;
  const describe = (f) => {
    let st = { current: false, legacy: false, patched: false, canary: false, supplement: false };
    try { st = policyState(fs.readFileSync(f, 'utf8')); } catch {}
    return {
      file: f,
      patched: st.patched,
      state: st.current ? 'current' : (st.legacy ? 'legacy' : 'clean'),
      canary: st.canary,
      supplement: st.supplement,
    };
  };
  const sys = collectSystemPromptFiles(userDir).map(describe);
  const tpl = collectTemplateFiles(resourcesDirs).map(describe);
  const patchedFiles = [...sys, ...tpl].filter((f) => f.patched).map((f) => f.file);
  const manifestPath = path.join(userDir, BACKUP_DIR_NAME, MANIFEST_NAME);
  const manifest = readManifest(manifestPath);
  return {
    userDir,
    resourcesDirs,
    systemPromptFiles: {
      total: sys.length,
      patched: sys.filter((f) => f.patched).length,
      canary: sys.filter((f) => f.canary).length,
      supplement: sys.filter((f) => f.supplement).length,
      legacy: sys.filter((f) => f.state === 'legacy').length,
      files: sys,
    },
    templateFiles: {
      total: tpl.length,
      patched: tpl.filter((f) => f.patched).length,
      canary: tpl.filter((f) => f.canary).length,
      supplement: tpl.filter((f) => f.supplement).length,
      files: tpl,
    },
    backupManifest: fs.existsSync(manifestPath),
    settings: manifest.settings || {},
    backup: backupReport(userDir, patchedFiles),
  };
}

module.exports = {
  apply,
  revert,
  status,
  adoptBackups,
  collectSystemPromptFiles,
  collectTemplateFiles,
  policyState,
  normalizePolicy,
  backupReport,
  prune,
  POLICY_BLOCK_RE,
  LEGACY_BLOCK_RE,
};
