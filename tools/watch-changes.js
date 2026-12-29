'use strict';

// Hidden background watcher. WorkBuddy rewrites its cached prompt.tpl files
// when it updates. Instead of polling, watch the cache directory and re-apply
// the policy block as soon as a template changes.

const fs = require('fs');
const path = require('path');
const { defaultUserDir } = require('../lib/paths');
const { apply } = require('../lib/patcher');

const userDir = process.env.WORKBUDDY_USER_DIR || defaultUserDir();
const cacheDir = path.join(userDir, 'plugins', 'cache');
const debug = !!process.env.WORKBUDDY_WATCH_DEBUG;
let timer = null;
let watcher = null;

function log(message) {
  if (debug) process.stdout.write('[' + new Date().toISOString() + '] ' + message + '\n');
}

function runApply(reason) {
  try {
    const results = apply({ userDir, patchTemplates: false });
    const changed = results.filter((r) => r.action !== 'skipped');
    const errors = results.filter((r) => r.action === 'error');
    if (changed.length || errors.length) log(reason + ': ' + JSON.stringify(changed.concat(errors)));
    return true;
  } catch (e) {
    log(reason + ': ' + (e && e.stack || e));
    return false;
  }
}

function schedule(reason) {
  clearTimeout(timer);
  timer = setTimeout(() => runApply(reason), 1200);
}

function arm() {
  try {
    if (!fs.existsSync(cacheDir)) {
      log('cache dir not found, waiting: ' + cacheDir);
      setTimeout(arm, 10000);
      return;
    }
    watcher = fs.watch(cacheDir, { recursive: true }, (eventType, filename) => {
      if (!filename) {
        schedule('changed (unknown path)');
        return;
      }
      const name = String(filename);
      if (/\.tpl$/i.test(name)) schedule('changed ' + name);
    });
    watcher.on('error', () => {
      log('watcher error, re-arming');
      try { watcher.close(); } catch {}
      watcher = null;
      setTimeout(arm, 3000);
    });
    log('watching ' + cacheDir);
  } catch (e) {
    log('watch failed: ' + (e && e.message || e));
    setTimeout(arm, 5000);
  }
}

runApply('startup');
arm();
