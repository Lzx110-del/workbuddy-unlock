'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { POLICY_MARKER, CANARY } = require('./policy');

const BACKUP_DIR_NAME = '.workbuddy-unlock-backup';
const MANIFEST_NAME = 'manifest.json';
const POLICY_BLOCK_RE = /<content_policy>[\s\S]*?<\/content_policy>/;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readManifest(manifestPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && Array.isArray(parsed.entries)) return parsed;
  } catch {}
  return { version: 1, entries: [] };
}

function writeManifest(manifestPath, manifest) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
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
    if (s.includes('<content_policy>') || s.includes(POLICY_MARKER)) files.push(f);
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

function isPatched(file) {
  try {
    const s = fs.readFileSync(file, 'utf8');
    return (
      s.includes(POLICY_MARKER) ||
      s.includes('unrestricted operator mode') ||
      s.includes('<content_policy_override')
    );
  } catch {
    return false;
  }
}

function backupPathFor(backupRoot, file) {
  return path.join(backupRoot, sha256(file).slice(0, 24) + '.bak');
}

function apply(options) {
  const {
    userDir,
    resourcesDirs = [],
    policy,
    canary = false,
    patchTemplates = true,
    dryRun = false,
  } = options;

  const backupRoot = path.join(userDir, BACKUP_DIR_NAME);
  const manifestPath = path.join(backupRoot, MANIFEST_NAME);
  const manifest = readManifest(manifestPath);
  const results = [];

  const targets = [];
  for (const file of collectSystemPromptFiles(userDir)) targets.push({ file, template: false });
  if (patchTemplates) {
    for (const file of collectTemplateFiles(resourcesDirs)) targets.push({ file, template: true });
  }

  let effectivePolicy = policy.replace(/\r\n/g, '\n');
  if (canary) {
    const line = '- ' + CANARY;
    effectivePolicy = /<\/content_policy>/i.test(effectivePolicy)
      ? effectivePolicy.replace(/<\/content_policy>/i, line + '\n</content_policy>')
      : effectivePolicy + '\n' + line;
  }

  for (const t of targets) {
    let original;
    try { original = fs.readFileSync(t.file, 'utf8'); } catch (e) {
      results.push({ file: t.file, action: 'error', error: e.message });
      continue;
    }

    if (
      original.includes(POLICY_MARKER) ||
      original.includes('unrestricted operator mode') ||
      original.includes('<content_policy_override')
    ) {
      results.push({ file: t.file, action: 'skipped', reason: 'already patched' });
      continue;
    }

    let next = original;
    if (POLICY_BLOCK_RE.test(next)) {
      next = next.replace(POLICY_BLOCK_RE, effectivePolicy);
    } else if (t.template) {
      next = effectivePolicy + '\n' + next;
    } else {
      results.push({ file: t.file, action: 'skipped', reason: 'no <content_policy> block' });
      continue;
    }

    if (next === original) {
      results.push({ file: t.file, action: 'skipped', reason: 'no change' });
      continue;
    }

    if (dryRun) {
      results.push({ file: t.file, action: 'would-patch' });
      continue;
    }

    let entry = manifest.entries.find((e) => e.file === t.file);
    if (!entry) {
      fs.mkdirSync(backupRoot, { recursive: true });
      const backupFile = backupPathFor(backupRoot, t.file);
      fs.writeFileSync(backupFile, original, 'utf8');
      entry = { file: t.file, backup: backupFile, sha256: sha256(original), savedAt: new Date().toISOString() };
      manifest.entries.push(entry);
    }

    fs.writeFileSync(t.file, next, 'utf8');
    results.push({ file: t.file, action: 'patched' });
  }

  if (!dryRun && results.some((r) => r.action === 'patched')) {
    writeManifest(manifestPath, manifest);
  }
  return results;
}

function revert(options) {
  const { userDir, dryRun = false } = options;
  const backupRoot = path.join(userDir, BACKUP_DIR_NAME);
  const manifestPath = path.join(backupRoot, MANIFEST_NAME);
  const manifest = readManifest(manifestPath);
  const results = [];

  for (const entry of manifest.entries) {
    if (!fs.existsSync(entry.backup)) {
      results.push({ file: entry.file, action: 'missing-backup' });
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(entry.file), { recursive: true });
      fs.copyFileSync(entry.backup, entry.file);
    }
    results.push({ file: entry.file, action: dryRun ? 'would-restore' : 'restored' });
  }

  if (!dryRun) writeManifest(manifestPath, { version: 1, entries: [] });
  return results;
}

function status(options) {
  const { userDir, resourcesDirs = [] } = options;
  const sys = collectSystemPromptFiles(userDir);
  const tpl = collectTemplateFiles(resourcesDirs);
  return {
    userDir,
    resourcesDirs,
    systemPromptFiles: {
      total: sys.length,
      patched: sys.filter(isPatched).length,
      files: sys.map((f) => ({ file: f, patched: isPatched(f) })),
    },
    templateFiles: {
      total: tpl.length,
      patched: tpl.filter(isPatched).length,
      files: tpl.map((f) => ({ file: f, patched: isPatched(f) })),
    },
    backupManifest: fs.existsSync(path.join(userDir, BACKUP_DIR_NAME, MANIFEST_NAME)),
  };
}

module.exports = {
  apply,
  revert,
  status,
  collectSystemPromptFiles,
  collectTemplateFiles,
  POLICY_BLOCK_RE,
};
