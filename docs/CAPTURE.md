# 可选：抓取真实请求体

想确认 system message 里到底有没有你的策略时，可以把 `tools/capture-hook.cjs` 挂进 WorkBuddy 的 Node 运行时（5.13.2 实测路径）：

1. 找到
   `…\versions\<ver>\resources\app.asar.unpacked\node_modules\@genie\agent-harness\cli\dist-server\agent-server.cjs`，先备份。
2. 在文件**第一行**之前插入：

   ```js
   /* wb-unlock-capture */ try { require("D:/workbuddy-unlock/tools/capture-hook.cjs"); } catch (e) {}
   ```

   （把路径换成你的仓库实际位置。）
3. 可选：设置环境变量 `WORKBUDDY_UNLOCK_CAPTURE=D:\workbuddy-unlock-capture`（默认 `~/.workbuddy-unlock-capture`）。重启 WorkBuddy，发送一条消息。
4. 目录里会出现 `req-*.json`（`{url, headers, b64, len}`）。请求体通常是 gzip：

   ```js
   const fs = require("fs"), zlib = require("zlib");
   const d = JSON.parse(fs.readFileSync(".../req-xxxx.json", "utf8"));
   const body = JSON.parse(zlib.gunzipSync(Buffer.from(d.b64, "base64")).toString("utf8"));
   console.log(body.messages[0].role, body.messages[0].content.slice(0, 300));
   ```

5. 用完把第 2 步插入的那一行删掉（或恢复备份）。

说明：hook 只拦截 `http/https.request` 与 `fetch`，只记录 URL 含 `chat/completions` 的请求。**它会把请求头（含鉴权头）一起存进 json，分享抓包前请自行删掉 headers。**
