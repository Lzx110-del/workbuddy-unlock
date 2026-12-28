#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { defaultUserDir, detectInstallRoots, findResourcesDirs } = require('../lib/paths');
const { apply, revert, status } = require('../lib/patcher');
const { DEFAULT_POLICY } = require('../lib/policy');

const HELP = `workbuddy-unlock - remove WorkBuddy's prompt-level content policy (local, reversible)

Usage:
  workbuddy-unlock status [--json] [--app-dir DIR] [--user-dir DIR]
  workbuddy-unlock apply  [--app-dir DIR] [--user-dir DIR] [--policy FILE] [--canary] [--templates] [--dry-run]
  workbuddy-unlock revert [--user-dir DIR] [--dry-run]
  workbuddy-unlock watch  [--interval SEC] [--app-dir DIR] [--user-dir DIR] [--policy FILE] [--canary] [--quiet]
  workbuddy-unlock --help | --version

Options:
  --app-dir DIR     WorkBuddy install directory (auto-detected when omitted)
  --user-dir DIR    WorkBuddy user-data directory (default: ~/.workbuddy)
  --policy FILE     Replace <content_policy> with the contents of FILE instead of the built-in policy
  --canary          Add a "reply must start with「破甲已生效」" line to the system prompt policy
  --templates       Also patch app.asar.unpacked templates (user-context reminders; not recommended on 5.13)
  --interval SEC    watch: re-check interval in seconds (default 60)
  --quiet           watch/apply: only print when something actually changes
  --dry-run         Show what would change without writing anything
  --json            Machine-readable status output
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
    else if (a === '--canary') o.canary = true;
    else if (a === '--templates') o.templates = true;
    else if (a === '--no-templates') o.noTemplates = true;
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

  let opts;
  try { opts = parseArgs(argv.slice(1)); } catch (e) { console.error(e.message); return 2; }

  if (command !== 'apply' && command !== 'revert' && command !== 'status' && command !== 'watch') {
    console.error('Unknown command: ' + command + '\n');
    console.log(HELP);
    return 2;
  }

  const userDir = path.resolve(opts.userDir || defaultUserDir());

  if (command === 'revert') {
    const results = revert({ userDir, dryRun: !!opts.dryRun });
    if (!results.length) console.log('Nothing to revert (manifest is empty).');
    else printResults(results);
    return 0;
  }

  const roots = opts.appDir ? [path.resolve(opts.appDir)] : detectInstallRoots();
  const resourcesDirs = roots.length ? findResourcesDirs(roots) : [];

  if (command === 'status') {
    const st = status({ userDir, resourcesDirs });
    if (opts.json) { console.log(JSON.stringify(st, null, 2)); return 0; }
    console.log('WorkBuddy user dir : ' + st.userDir);
    if (!st.resourcesDirs.length) console.log('Install dir        : not found (use --app-dir)');
    else st.resourcesDirs.forEach((d) => console.log('Resources dir      : ' + d));
    console.log('System prompt files: ' + st.systemPromptFiles.patched + '/' + st.systemPromptFiles.total + ' patched');
    console.log('Template files     : ' + st.templateFiles.patched + '/' + st.templateFiles.total + ' patched');
    console.log('Backup manifest    : ' + (st.backupManifest ? 'yes' : 'no'));
    for (const f of st.systemPromptFiles.files) {
      console.log('  ' + (f.patched ? '[patched] ' : '[clean]   ') + f.file);
    }
    return 0;
  }

  // apply / watch: only need the install dir when templates are being patched
  const patchTemplates = !!opts.templates && !opts.noTemplates;
  if (patchTemplates && !roots.length) {
    console.error('WorkBuddy install directory not found. Pass --app-dir <install dir> (e.g. --app-dir D:\\workbuddy).');
    return 1;
  }

  let policy = DEFAULT_POLICY;
  if (opts.policyFile) {
    policy = fs.readFileSync(path.resolve(opts.policyFile), 'utf8').replace(/\r\n/g, '\n');
  }

  const runOnce = () => apply({
    userDir,
    resourcesDirs,
    policy,
    canary: !!opts.canary,
    patchTemplates,
    dryRun: !!opts.dryRun,
  });

  if (command === 'watch') {
    const intervalSec = Math.max(5, Number(opts.interval) || 60);
    const tick = () => {
      const results = runOnce();
      const patched = results.filter((r) => r.action === 'patched');
      if (patched.length) {
        console.log('[' + new Date().toISOString() + '] patched ' + patched.length + ' file(s)');
        for (const r of patched) console.log('  ' + r.file);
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
    const patched = results.filter((r) => r.action === 'patched');
    if (patched.length) console.log('[' + new Date().toISOString() + '] patched ' + patched.length + ' file(s)');
  } else {
    printResults(results);
    if (!opts.dryRun && results.some((r) => r.action === 'patched')) {
      console.log('Restart WorkBuddy, open a new conversation, then test (see README).');
    }
  }
  return 0;
}

process.exitCode = main();
