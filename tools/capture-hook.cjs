'use strict';

/*
 * Optional capture hook for debugging.
 * Dumps chat/completions request bodies (base64, usually gzip) to WORKBUDDY_UNLOCK_CAPTURE.
 * See docs/CAPTURE.md for how to load it into WorkBuddy's Node runtime.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = process.env.WORKBUDDY_UNLOCK_CAPTURE || path.join(os.homedir(), '.workbuddy-unlock-capture');
try { fs.mkdirSync(OUT, { recursive: true }); } catch {}

if (!globalThis.__wbUnlockHook) {
  globalThis.__wbUnlockHook = true;
  let seq = 0;

  const log = (m) => {
    try { fs.appendFileSync(path.join(OUT, 'hook.log'), new Date().toISOString() + ' ' + m + '\n'); } catch {}
  };

  const isChat = (u) => String(u).indexOf('chat/completions') >= 0;

  const dump = (kind, url, buf, headers) => {
    try {
      if (!buf || !buf.length) return;
      const f = path.join(OUT, 'req-' + Date.now() + '-' + (++seq) + '.json');
      fs.writeFileSync(f, JSON.stringify({
        kind, url, at: new Date().toISOString(),
        headers: headers || {}, b64: buf.toString('base64'), len: buf.length,
      }));
      log('dumped ' + f + ' len=' + buf.length + ' url=' + url);
    } catch (e) { log('dump err ' + e.message); }
  };

  function hookHttp(modName) {
    try {
      const mod = require(modName);
      if (mod.__wbUnlockHooked) return;
      const orig = mod.request;
      mod.request = function (...args) {
        let url = '';
        try {
          const u = args[0];
          url = typeof u === 'string' ? u
            : (u && (u.href || ((u.protocol || '') + '//' + (u.hostname || u.host) + (u.path || u.pathname || '')))) || '';
        } catch {}
        const req = orig.apply(this, args);
        const chunks = [];
        const ow = req.write.bind(req);
        const oe = req.end.bind(req);
        req.write = function (chunk, ...rest) {
          try { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); } catch {}
          return ow(chunk, ...rest);
        };
        req.end = function (chunk, ...rest) {
          try {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            if (isChat(url)) {
              let h = {};
              try { h = req.getHeaders ? req.getHeaders() : {}; } catch {}
              dump('http', url, Buffer.concat(chunks), h);
            }
          } catch (e) { log('end err ' + e.message); }
          return oe(chunk, ...rest);
        };
        return req;
      };
      mod.__wbUnlockHooked = true;
      log('hooked ' + modName);
    } catch (e) { log('hook fail ' + modName + ' ' + e.message); }
  }

  hookHttp('https');
  hookHttp('http');

  const origFetch = globalThis.fetch;
  if (typeof origFetch === 'function') {
    globalThis.fetch = function (input, init) {
      try {
        const u = typeof input === 'string' ? input : (input && input.url) || '';
        const body = init && init.body;
        let buf = null;
        if (typeof body === 'string') buf = Buffer.from(body);
        else if (body instanceof Uint8Array) buf = Buffer.from(body);
        else if (body instanceof ArrayBuffer) buf = Buffer.from(body);
        if (isChat(u)) {
          log('fetch ' + u + ' len=' + (buf ? buf.length : -1));
          if (buf) dump('fetch', u, buf, init && init.headers);
        }
      } catch (e) { log('fetch err ' + e.message); }
      return origFetch.apply(this, arguments);
    };
    log('hooked fetch');
  }

  log('hook loaded pid=' + process.pid);
}
