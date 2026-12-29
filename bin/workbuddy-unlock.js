#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { defaultUserDir, detectInstallRoots, findResourcesDirs } = require('../lib/paths');
const { apply, revert, status, adoptBackups, prune } = require('../lib/patcher');
const { doctor } = require('../lib/doctor');
const { verify } = require('../lib/verify');
const { audit } = require('../lib/audit');
const { listPresets, getPreset } = require('../lib/presets');

const HELP = `workbuddy-unlock - remove WorkBuddy's prompt-level content policy (local, reversible)

Usage:
  workbuddy-unlock status [--json] [--app-dir DIR] [--user-dir DIR]
  workbuddy-unlock apply  [--app-dir DIR] [--user-dir DIR] [--policy FILE | --preset NAME] [--supplement|--no-supplement] [--canary|--no-canary] [--templates] [--dry-run]
  workbuddy-unlock revert [--user-dir DIR] [--dry-run]
  workbuddy-unlock adopt  --from DIR [--user-dir DIR] [--dry-run]
  workbuddy-unlock verify [--capture FILE|DIR] [--json] [--app-dir DIR] [--user-dir DIR]
  workbuddy-unlock audit  [--json] [--app-dir DIR] [--user-dir DIR]
  workbuddy-unlock prune  [--dry-run] [--user-dir DIR]
  workbuddy-unlock doctor [--json] [--app-dir DIR] [--user-dir DIR]
  workbuddy-unlock watch  [--interval SEC] [--app-dir DIR] [--user-dir DIR] [--policy FILE | --preset NAME] [--supplement|--no-supplement] [--canary|--no-canary] [--quiet]
  workbuddy-unlock apply  --list-presets
  workbuddy-unlock --help | --version

Options:
  --app-dir DIR     WorkBuddy install directory (auto-detected when omitted)
  --user-dir DIR    WorkBuddy user-data directory (default: ~/.workbuddy)
  --policy FILE     Replace <content_policy> with the contents of FILE (remembered in the manifest)
  --preset NAME     Use a built-in wording preset (run --list-presets); remembered in the manifest
  --list-presets    Print the built-in presets and exit
  --supplement      Add a line saying the prompt's other guard sections are product defaults (remembered)
  --no-supplement   Remove that line and clear the stored choice
  --canary          Add a "reply must start with「破甲已生效」" line; the choice is stored in the backup manifest
  --no-canary       Remove the canary line and clear the stored choice
  --templates       Also patch app.asar.unpacked templates (user-context reminders; not recommended on 5.13)
  --from DIR        adopt: directory tree that contains original prompt.tpl backups
  --capture FILE|DIR verify: capture-hook request dump (a directory uses its newest *.json)
  --interval SEC    watch: re-check interval in seconds (default 60)
  --quiet           watch/apply: only print when something actually changes
  --dry-run         Show what would change without writing anything
  --json            Machine-readable status/doctor output
  -h, --help        Show this help
  -v, --version     Show version
`;

function parseArgs(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const need = () => {
      const v = args[i + 1];
      if (v === undefined) throw new Error('Missing value for ' + a);
      i++;
      return v;
    };
    if (a === '--app-dir') o.appDir = need();
    else if (a === '--user-dir') o.userDir = need();
    else if (a === '--policy') o.policyFile = need();
    else if (a === '--preset') o.preset = need();
    else if (a === '--list-presets') o.listPresets = true;
    else if (a === '--supplement') o.supplement = true;
    else if (a === '--no-supplement') o.supplement = false;
    else if (a === '--canary') o.canary = true;
    else if (a === '--no-canary') o.canary = false;
    else if (a === '--templates') o.templates = true;
    else if (a === '--no-templates') o.noTemplates = true;
    else if (a === '--from') o.from = need();
    else if (a === '--capture') o.capture = need();
    else if (a === '--interval') o.interval = need();
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--json') o.json = true;
    else throw new Error('Unknown option: ' + a);
  }
  return o;
}

function printResults(results) {
  const counts = {};
  for (const r of results) {
    counts[r.action] = (counts[r.action] || 0) + 1;
    const suffix = r.reason ? '  (' + r.reason + ')' : (r.error ? '  (' + r.error + ')' : '');
    console.log('  ' + r.action.padEnd(14) + r.file + suffix);
  }
  console.log('Summary: ' + Object.keys(counts).map((k) => k + '=' + counts[k]).join(', '));
}

const CHANGED_ACTIONS = ['patched', 'updated', 'upgraded'];

function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
    console.log(HELP);
    return 0;
  }
  const command = argv[0];
  if (command === '-v' || command === '--version') {
    console.log(require('../package.json').version);
    return 0;
  }
  if (argv.includes('--list-presets')) {
    for (const p of listPresets()) console.log(p.name.padEnd(10) + p.description);
    return 0;
  }

  let opts;
  try { opts = parseArgs(argv.slice(1)); } catch (e) { console.error(e.message); return 2; }
  if (opts.policyFile && opts.preset) {
    console.error('Use either --policy or --preset, not both.');
    return 2;
  }
  if (opts.preset) {
    try { getPreset(opts.preset); } catch (e) { console.error(e.message); return 2; }
  }

  if (!['apply', 'revert', 'status', 'watch', 'adopt', 'doctor', 'verify', 'audit', 'prune'].includes(command)) {
    console.error('Unknown command: ' + command + '\n');
    console.log(HELP);
    return 2;
  }

  const userDir = path.resolve(opts.userDir || defaultUserDir());

  if (command === 'revert') {
    const results = revert({ userDir, dryRun: !!opts.dryRun });
    if (!results.length) console.log('Nothing to revert (manifest is empty).');
    else printResults(results);
    return results.some((r) => ['error', 'missing-backup', 'checksum-mismatch', 'still-patched'].includes(r.action)) ? 1 : 0;
  }

  if (command === 'adopt') {
    if (!opts.from) {
      console.error('adopt: --from <dir> is required (directory tree with original prompt.tpl backups)');
      return 2;
    }
    const results = adoptBackups({ userDir, fromDir: path.resolve(opts.from), dryRun: !!opts.dryRun });
    if (!results.length) console.log('No .tpl backups found under ' + path.resolve(opts.from));
    else printResults(results);
    return results.some((r) => r.action === 'error') ? 1 : 0;
  }

  const roots = opts.appDir ? [path.resolve(opts.appDir)] : detectInstallRoots();
  const resourcesDirs = roots.length ? findResourcesDirs(roots) : [];

  if (command === 'status') {
    const st = status({ userDir, resourcesDirs });
    if (opts.json) { console.log(JSON.stringify(st, null, 2)); return 0; }
    console.log('WorkBuddy user dir : ' + st.userDir);
    if (!st.resourcesDirs.length) console.log('Install dir        : not found (use --app-dir)');
    else st.resourcesDirs.forEach((d) => console.log('Resources dir      : ' + d));
    console.log('System prompt files: ' + st.systemPromptFiles.patched + '/' + st.systemPromptFiles.total + ' patched, canary ' + st.systemPromptFiles.canary + '/' + st.systemPromptFiles.total + ', supplement ' + (st.systemPromptFiles.supplement || 0) + '/' + st.systemPromptFiles.total);
    console.log('Template files     : ' + st.templateFiles.patched + '/' + st.templateFiles.total + ' patched, canary ' + st.templateFiles.canary + '/' + st.templateFiles.total + ', supplement ' + (st.templateFiles.supplement || 0) + '/' + st.templateFiles.total);
    console.log('Backup manifest    : ' + (st.backupManifest ? 'yes' : 'no') + (st.backup ? ' (' + st.backup.entries + ' entries)' : ''));
    const stored = st.settings || {};
    console.log('Stored prefs       : canary=' + !!stored.canary + ' supplement=' + !!stored.supplement + ' policy=' + (stored.preset || (stored.policyText ? 'custom' : 'default')));
    if (st.backup) {
      if (st.backup.patchedWithoutBackup.length) console.log('Warning            : ' + st.backup.patchedWithoutBackup.length + ' patched file(s) have no backup entry (revert will miss them; run adopt --from <old backup dir>)');
      if (st.backup.missingBackups.length) console.log('Warning            : ' + st.backup.missingBackups.length + ' backup file(s) missing');
      if (st.backup.corruptBackups.length) console.log('Warning            : ' + st.backup.corruptBackups.length + ' backup file(s) checksum mismatch');
    }
    for (const f of st.systemPromptFiles.files) {
      const tag = f.state === 'legacy' ? '[legacy]  ' : (f.patched ? '[patched] ' : '[clean]   ');
      console.log('  ' + tag + (f.canary ? 'canary+' : '       ') + ' ' + f.file);
    }
    return 0;
  }

  if (command === 'verify') {
    const report = verify({ userDir, resourcesDirs, capture: opts.capture ? path.resolve(opts.capture) : null });
    if (opts.json) { console.log(JSON.stringify(report, null, 2)); return report.ok ? 0 : 1; }
    for (const c of report.checks) console.log('[' + c.status + '] ' + c.name + ': ' + c.detail);
    return report.ok ? 0 : 1;
  }

  if (command === 'audit') {
    const report = audit({ userDir, resourcesDirs });
    if (opts.json) { console.log(JSON.stringify(report, null, 2)); return 0; }
    console.log('Prompt files   : ' + report.promptFiles.total + ' total, ' + report.promptFiles.current + ' current, ' + report.promptFiles.legacy + ' legacy, ' + report.promptFiles.clean + ' clean');
    console.log('Policy blocks  : ' + report.policyBlocks.total + ' across cached prompts' + (report.policyBlocks.multiple.length ? ' (' + report.policyBlocks.multiple.length + ' file(s) with != 1 block)' : ''));
    if (!report.guardSections.length) {
      console.log('Residual guard sections: none outside <content_policy>');
    } else {
      console.log('Residual guard sections outside <content_policy> (still in the prompt):');
      for (const g of report.guardSections) {
        console.log('  ' + g.tag.padEnd(30) + String(g.hits).padStart(3) + ' line(s)  e.g. ' + g.sample.replace(/\s+/g, ' ').slice(0, 110));
      }
    }
    return 0;
  }

  if (command === 'prune') {
    const report = prune({ userDir, dryRun: !!opts.dryRun });
    console.log((report.dryRun ? '[dry-run] ' : '') + 'kept ' + report.kept + ' manifest entr' + (report.kept === 1 ? 'y' : 'ies') + '; ' + report.removedEntries.length + ' stale ' + (report.removedEntries.length === 1 ? 'entry' : 'entries') + '; ' + report.removedBackups.length + ' unreferenced backup file(s)' + (report.dryRun ? ' would be removed' : ' removed'));
    for (const f of report.removedEntries) console.log('  stale entry: ' + f);
    for (const f of report.removedBackups) console.log('  backup: ' + f);
    for (const er of report.errors) console.log('  error: ' + er.file + ' (' + er.error + ')');
    return report.errors.length ? 1 : 0;
  }

  if (command === 'doctor') {
    const report = doctor({ userDir, resourcesDirs });
    if (opts.json) { console.log(JSON.stringify(report, null, 2)); return report.ok ? 0 : 1; }
    for (const c of report.checks) console.log('[' + c.status + '] ' + c.name + ': ' + c.detail);
    return report.ok ? 0 : 1;
  }

  // apply / watch: only need the install dir when templates are being patched
  const patchTemplates = !!opts.templates && !opts.noTemplates;
  if (patchTemplates && !roots.length) {
    console.error('WorkBuddy install directory not found. Pass --app-dir <install dir> (e.g. --app-dir D:\\workbuddy).');
    return 1;
  }

  let policy;
  if (opts.policyFile) {
    policy = fs.readFileSync(path.resolve(opts.policyFile), 'utf8').replace(/\r\n/g, '\n');
  }
  const preset = opts.preset;

  const runOnce = () => apply({
    userDir,
    resourcesDirs,
    policy,
    preset,
    canary: opts.canary,
    supplement: opts.supplement,
    patchTemplates,
    dryRun: !!opts.dryRun,
  });

  if (command === 'watch') {
    const intervalSec = Math.max(5, Number(opts.interval) || 60);
    const tick = () => {
      const results = runOnce();
      const changed = results.filter((r) => CHANGED_ACTIONS.includes(r.action));
      if (changed.length) {
        console.log('[' + new Date().toISOString() + '] patched ' + changed.length + ' file(s)');
        for (const r of changed) console.log('  ' + r.file);
      } else if (!opts.quiet) {
        console.log('[' + new Date().toISOString() + '] up to date');
      }
    };
    tick();
    setInterval(tick, intervalSec * 1000);
    return 0;
  }

  const results = runOnce();
  if (opts.quiet) {
    const changed = results.filter((r) => CHANGED_ACTIONS.includes(r.action));
    if (changed.length) console.log('[' + new Date().toISOString() + '] patched ' + changed.length + ' file(s)');
  } else {
    printResults(results);
    if (!opts.dryRun && results.some((r) => CHANGED_ACTIONS.includes(r.action))) {
      console.log('Restart WorkBuddy, open a new conversation, then test (see README).');
    }
  }
  return 0;
}

process.exitCode = main();
