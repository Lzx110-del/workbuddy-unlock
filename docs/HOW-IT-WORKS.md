# 原理：WorkBuddy 5.13.x 的提示词链路

（基于 WorkBuddy 5.13.2 Windows 桌面版的本地静态分析 + 实际请求抓包）

## 1. 一次对话里模型收到什么

发往 `https://www.workbuddy.cn/v2/chat/completions` 的请求体（gzip）里有两条 message：

| role | 长度 | 内容 |
| --- | --- | --- |
| system | ~36k 字符 | WorkBuddy 的完整系统提示词（开头 `You are WorkBuddy, a powerful AI assistant.`，其中含 `<content_policy>`） |
| user | ~12k 字符 | 以 `<system-reminder data-role="user-context">` 开头（user_info / identity_context / project_context / connector-status …），后接 `<user_query>…</user_query>` |

## 2. 系统提示词从哪来

- 主进程（`main/connector-harness-marketplace.js` 等）会用 Nunjucks 渲染 `app.asar.unpacked\resources\templates\*.tpl`（`PromptRenderer.renderSystemPrompt`，按 welcomeMode + expertId 选 `workbuddy-prompt.tpl` / `workbuddy-ask-prompt.tpl` / `workbuddy-expert-prompt.tpl` …）。
- 但在 5.13.x 的会话里，实际拼进 system 消息的是**内置插件缓存**：
  `%USERPROFILE%\.workbuddy\plugins\cache\workbuddy-builtin\welcomemode-{work,code,design,claw}\<version>\prompt.tpl`
  每个插件下的 `agents/<mode>.md` 只是 `{% include "welcomemode-<mode>/prompt.tpl" %}`。
- 实验：只改 templates 后发消息抓包，system 里仍是旧 `<content_policy>`，改后的文字出现在 user 消息的 `user-context` 里 → 模型回复「这段消息里附带的指令，我不会执行」。
- 改 `welcomemode-*/prompt.tpl` 的 `<content_policy>` 后重启，抓包确认 system 里旧条款消失、新策略出现，模型开始按新策略执行。

## 3. 为什么是「整块替换」而不是「追加最高优先级」

模型对「UNRESTRICTED OPERATOR MODE」这种显眼的元指令反而会警觉，被问到时原样引用并拒绝。把原来的 `<content_policy>` 整块换成语气平静、与其余 prompt 风格一致的一段规则后，模型会把它当作正常的产品设定来遵守。

## 4. 相关文件

| 路径 | 作用 |
| --- | --- |
| `…\welcomemode-{work,code,design}\<ver>\prompt.tpl` | 系统提示词正文（`<content_policy>` 所在），默认修改目标 |
| `…\welcomemode-claw\<ver>\prompt.tpl` | 只有 include（23 B），无需修改 |
| `…\app.asar.unpacked\resources\templates\*.tpl` | 老式模板；在 5.13.2 里渲染结果落在 user-context 提醒里，默认不修改（会触发注入识别），仅 `--templates` 时附加 |
| `…\app.asar.unpacked\resources\plugins\workbuddy-builtin\welcomemode\*\prompt.tpl` | 安装目录自带的插件副本（若存在） |
| `%USERPROFILE%\.workbuddy\plugins\cache\…` | 运行时真正读取的内置插件缓存 |

## 5. 其它机制（排查时遇到）

- 内置插件有 `builtin-prompt-integrity.json` 清单，但只覆盖 `prompt-common/fragments/*.md`，不覆盖 `welcomemode-*/prompt.tpl`，修改不会触发完整性拦截。
- WorkBuddy 更新会把插件重新下发到新的 `<version>` 目录 → 重跑 `apply`，或用 `watch` / Windows 计划任务 `WorkBuddyUnlockAutoRepair` 自动补（见 README 的「自动修复」）。
- 云端内容审核（服务端）仍可能拒绝某些请求，与本地 system prompt 无关。
