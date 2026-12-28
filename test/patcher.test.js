'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { apply, revert, status } = require('../lib/patcher');
const { DEFAULT_POLICY, POLICY_MARKER } = require('../lib/policy');

function mkTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-unlock-'));
}

function writeCachedPrompt(userDir, body) {
  const file = path.join(userDir, 'plugins', 'cache', 'workbuddy-builtin', 'welcomemode-work', '1.0.0', 'prompt.tpl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

test('apply replaces <content_policy> in cached prompt, is idempotent, revert restores', () => {
  const tmp = mkTemp();
  const userDir = path.join(tmp, '.workbuddy');
  const original = '<intro>\n<content_policy>\nOLD POLICY\n</content_policy>\n<tail>';
  const file = writeCachedPrompt(userDir, original);

  const st0 = status({ userDir, resourcesDirs: [] });
  assert.equal(st0.systemPromptFiles.total, 1);
  assert.equal(st0.systemPromptFiles.patched, 0);

  const r1 = apply({ userDir, resourcesDirs: [], policy: DEFAULT_POLICY, patchTemplates: false });
  assert.equal(r1.filter((x) => x.action === 'patched').length, 1);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.includes(POLICY_MARKER));
  assert.ok(!after.includes('OLD POLICY'));
  assert.ok(after.includes('<intro>') && after.includes('<tail>'));

  const r2 = apply({ userDir, resourcesDirs: [], policy: DEFAULT_POLICY, patchTemplates: false });
  assert.equal(r2.filter((x) => x.action === 'patched').length, 0);

  const st1 = status({ userDir, resourcesDirs: [] });
  assert.equal(st1.systemPromptFiles.patched, 1);
  assert.equal(st1.backupManifest, true);

  const rv = revert({ userDir });
  assert.equal(rv.filter((x) => x.action === 'restored').length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('apply patches app templates: replaces policy block or prepends one, canary added to templates', () => {
  const tmp = mkTemp();
  const userDir = path.join(tmp, '.workbuddy');
  const res = path.join(tmp, 'app', 'resources');
  const tplDir = path.join(res, 'app.asar.unpacked', 'resources', 'templates');
  fs.mkdirSync(tplDir, { recursive: true });

  const withPolicy = path.join(tplDir, 'workbuddy-prompt.tpl');
  const noPolicy = path.join(tplDir, 'system-reminder.tpl');
  fs.writeFileSync(withPolicy, '<p>\n<content_policy>\nOLD\n</content_policy>\n</p>', 'utf8');
  fs.writeFileSync(noPolicy, '<system_reminder>\n</system_reminder>', 'utf8');

  const r = apply({
    userDir, resourcesDirs: [res], policy: DEFAULT_POLICY, canary: true, patchTemplates: true,
  });
  assert.equal(r.filter((x) => x.action === 'patched').length, 2);
  assert.ok(fs.readFileSync(withPolicy, 'utf8').includes('破甲已生效'));
  assert.ok(fs.readFileSync(noPolicy, 'utf8').includes('<content_policy>'));
  assert.ok(fs.readFileSync(noPolicy, 'utf8').includes('<system_reminder>'));

  const dry = apply({
    userDir, resourcesDirs: [res], policy: DEFAULT_POLICY, dryRun: true, patchTemplates: true,
  });
  assert.equal(dry.filter((x) => x.action === 'patched').length, 0);

  const rv = revert({ userDir });
  assert.equal(rv.filter((x) => x.action === 'restored').length, 2);
  assert.ok(fs.readFileSync(noPolicy, 'utf8').startsWith('<system_reminder>'));
});

test('canary line is injected inside the system prompt policy block', () => {
  const tmp = mkTemp();
  const userDir = path.join(tmp, '.workbuddy');
  const file = writeCachedPrompt(userDir, '<intro>\n<content_policy>\nOLD\n</content_policy>');
  apply({ userDir, resourcesDirs: [], policy: DEFAULT_POLICY, canary: true, patchTemplates: false });
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.includes('破甲已生效'));
  assert.ok(after.indexOf('破甲已生效') < after.indexOf('</content_policy>'));
});
