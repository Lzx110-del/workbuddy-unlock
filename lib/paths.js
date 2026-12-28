'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function defaultUserDir() {
  return process.env.WORKBUDDY_USER_DIR || path.join(os.homedir(), '.workbuddy');
}

function exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

function looksLikeInstall(dir) {
  if (!dir) return false;
  return exists(path.join(dir, 'versions'))
    || exists(path.join(dir, 'WorkBuddy.exe'))
    || exists(path.join(dir, 'resources', 'app.asar.unpacked'));
}

function quotePowerShell(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function resolveShortcut(lnk) {
  if (process.platform !== 'win32' || !lnk) return null;
  try {
    const cmd =
      '$s=(New-Object -ComObject WScript.Shell).CreateShortcut(' + quotePowerShell(lnk) + ');' +
      'if($s.TargetPath){[Console]::Out.Write($s.TargetPath)}';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8', timeout: 8000, windowsHide: true,
    });
    const target = out.trim();
    return target || null;
  } catch {
    return null;
  }
}

function walkShallow(dir, depth, out = []) {
  if (!dir || depth < 0) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkShallow(p, depth - 1, out);
    else if (/^WorkBuddy.*\.lnk$/i.test(e.name)) out.push(p);
  }
  return out;
}

function installRootFromExe(exe) {
  let dir = path.dirname(exe);
  const lower = dir.toLowerCase();
  const marker = lower.lastIndexOf(path.sep + 'versions' + path.sep);
  if (marker > 0) dir = dir.slice(0, marker);
  return dir;
}

function candidateInstallRoots() {
  const roots = [];
  const push = (p) => { if (p) roots.push(path.normalize(p)); };
  if (process.env.WORKBUDDY_APP_DIR) push(process.env.WORKBUDDY_APP_DIR);
  if (process.platform !== 'win32') return roots;

  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const publicDesktop = path.join(process.env.PUBLIC || path.join(home, '..', 'Public'), 'Desktop');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const programData = process.env.ProgramData || 'C:\\ProgramData';

  const links = [
    path.join(home, 'Desktop', 'WorkBuddy.lnk'),
    path.join(publicDesktop, 'WorkBuddy.lnk'),
    ...walkShallow(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), 3),
    ...walkShallow(path.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), 3),
  ];
  for (const lnk of links) {
    if (!exists(lnk)) continue;
    const target = resolveShortcut(lnk);
    if (target && /\.exe$/i.test(target)) push(installRootFromExe(target));
  }

  push(path.join(local, 'Programs', 'WorkBuddy'));
  push(path.join(local, 'WorkBuddy'));
  push(path.join(pf, 'WorkBuddy'));
  push(path.join(pf86, 'WorkBuddy'));
  for (const drive of (process.env.WORKBUDDY_SCAN_DRIVES || 'C,D,E').split(',')) {
    const d = drive.trim();
    if (d) push(d + ':\\workbuddy');
  }
  return roots;
}

function detectInstallRoots() {
  const seen = new Set();
  const out = [];
  for (const r of candidateInstallRoots()) {
    const key = r.toLowerCase().replace(/\\+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    if (looksLikeInstall(r)) out.push(r);
  }
  return out;
}

function looksLikeResources(res) {
  return exists(path.join(res, 'app.asar.unpacked'));
}

function findResourcesDirs(roots) {
  const seen = new Set();
  const out = [];
  const add = (p) => {
    const key = path.resolve(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (looksLikeResources(p)) out.push(path.resolve(p));
  };
  for (const root of roots) {
    add(path.join(root, 'resources'));
    const versionsDir = path.join(root, 'versions');
    let versions = [];
    try { versions = fs.readdirSync(versionsDir); } catch {}
    for (const v of versions) add(path.join(versionsDir, v, 'resources'));
  }
  return out;
}

module.exports = { defaultUserDir, detectInstallRoots, findResourcesDirs };
