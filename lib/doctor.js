'use strict';

const fs = require('fs');
const { status } = require('./patcher');

function doctor(options) {
  const { userDir, resourcesDirs = [] } = options;
  const checks = [];
  const add = (name, state, detail) => checks.push({ name, status: state, detail });

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('node', nodeMajor >= 18 ? 'ok' : 'fail', 'v' + process.versions.node + ' (need >= 18)');
  add('user dir', fs.existsSync(userDir) ? 'ok' : 'fail', userDir);

  const st = status({ userDir, resourcesDirs });
  const s = st.systemPromptFiles;
  if (!s.total) {
    add('system prompts', 'fail', 'no cached prompt.tpl found under ' + userDir + '\\plugins\\cache');
  } else if (s.patched === s.total) {
    add('system prompts', s.legacy ? 'warn' : 'ok',
      s.patched + '/' + s.total + ' patched' + (s.legacy ? ', ' + s.legacy + ' legacy upgrade pending' : '') +
      ', canary ' + s.canary + '/' + s.total);
  } else {
    add('system prompts', 'warn', s.patched + '/' + s.total + ' patched' + (s.legacy ? ', ' + s.legacy + ' legacy' : ''));
  }

  if (st.settings && st.settings.canary && s.patched > s.canary) {
    add('canary', 'warn', 'canary preference is on but ' + (s.patched - s.canary) + ' patched file(s) lack the line');
  } else {
    add('canary', 'ok', 'preference ' + (st.settings && st.settings.canary ? 'on' : 'off') + ', ' + s.canary + '/' + s.total + ' file(s) carry it');
  }

  const suppPref = !!(st.settings && st.settings.supplement);
  const suppCount = s.supplement || 0;
  if (suppPref && s.patched > suppCount) {
    add('supplement', 'warn', 'supplement preference is on but ' + (s.patched - suppCount) + ' patched file(s) lack the line');
  } else if (!suppPref && suppCount > 0) {
    add('supplement', 'warn', 'supplement preference is off but ' + suppCount + ' file(s) still carry the line (run apply)');
  } else {
    add('supplement', 'ok', 'preference ' + (suppPref ? 'on' : 'off') + ', ' + suppCount + '/' + s.total + ' file(s) carry it');
  }

  const presetName = st.settings && st.settings.preset;
  const customText = st.settings && typeof st.settings.policyText === 'string' && st.settings.policyText;
  add('policy choice', 'ok', 'policy=' + (presetName || (customText ? 'custom' : 'default')) + ', it is reused when apply runs without --policy/--preset');

  const b = st.backup;
  if (b.entries) {
    const bad = b.missingBackups.length + b.corruptBackups.length;
    add('backups', bad ? 'fail' : 'ok', b.entries + ' entries, ' + b.missingBackups.length + ' missing, ' + b.corruptBackups.length + ' corrupt');
  } else {
    add('backups', 'warn', 'manifest is empty (no backup entries)');
  }
  if (b.patchedWithoutBackup.length) {
    add('revert coverage', 'warn', b.patchedWithoutBackup.length + ' patched file(s) have no backup entry; run `adopt --from <old backup dir>` if you kept originals');
  } else if (b.entries) {
    add('revert coverage', 'ok', 'every patched file has a backup entry');
  }

  if (st.resourcesDirs.length) add('install dir', 'ok', st.resourcesDirs.join('; '));
  else add('install dir', 'warn', 'not found (only the plugin cache can be checked; pass --app-dir)');

  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}

module.exports = { doctor };
