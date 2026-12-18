# 0.2.5：真正边生成边交出思考增量，不再整轮缓冲

本版本是 `0.2.1` 之后 `0.2.2`–`0.2.5` 连续修复的汇总发布：0.2.2 补全正文/思考结束块，0.2.3 将远端工具通知改为非执行性进度说明，0.2.4 只发送真实用户消息，0.2.5 在生成期间实时交付增量。以下重点记录 0.2.5 的最终修复与桌面实机验收。

## 现象

重启加载 0.2.4 后，发送“继续”，桌面已进入新轮且 ACP 子进程正常启动，但运行超过 2 分钟仍只看到 DSH 的“深度求索中，用时……”通用计时条，没有“思考”行，也没有持久化的助手消息。与此同时，独立真实 Hermes 探针约 20 秒即返回 80 条 `agent_thought_chunk` 和正常正文。

## 根因

原始 ACP 通知已经实时到达 `AcpClient`，`streamAcpTurn` 的 `_handleNotification` 也同步解码并推进内部队列；但生成器随后执行 `result = await client.prompt(...)`，必须先等整轮结束，才进入后面的 `for (;;) { yield queue.shift() }`。因此整个运行期间没有任何一个 `reasoning-delta` 或 `text-delta` 真正交给 DSH `agent-loop`，界面只能显示通用运行计时；直到整轮完成或超时才一次性吐出所有块。

旧会话在 900 秒超时后落盘的 `assistant/attempt` 含 200 条流记录、158716 字思考增量、0 字正文，终止原因是 `acp_timeout`。这证明 Hermes 实际在持续生成大量内容，问题出在适配器的交付时序，不是模型没有输出，也不是 DSH 只绘制了计时器。

## 修复

`src/main/turn.js` 的 `streamAcpTurn` 先启动 `client.prompt()` 的 promise 并保留结果/错误，不立即等待；远程通知唤醒并发消费循环，每到达一块就立刻 `yield` 给 DSH。prompt 结算后由 `.finally()` 标记结束并唤醒等待者，待队列排空再统一发出权威 `block-end` 与 `finish`。这样思考、正文和远端工具进度在整轮运行期间即可到达宿主，最终组装规则仍沿用 0.2.2–0.2.3 的完整结束块。

## 验证

- 新增模拟 ACP `LIVE:<ms>:<tail>` 行为：立即发思考与正文增量，延迟 1500 ms 才回复 `end_turn`。修复前首个生成块在 1509 ms 才出现，回归按预期失败；修复后首个块立即可取，完整文本与 `finish` 正常。`test/main.test.mjs` **7/7** 通过。
- 完整 `npm test` **36/36** 通过；`npm run check` 通过。
- 真实 Hermes 通过修复后的 `streamAcpTurn` 跑多步推理题：首个 `reasoning-delta` 在 **15506 ms** 被 `yield`，首个 `text-delta` 在 **23552 ms**，整轮 **25941 ms** 才结算；共交付 58 条思考增量（组装思考 869 字）、83 条正文增量（组装正文 432 字），最终 `finish.kind="stop"`。思考确实早于整轮完成约 10 秒送达下游。
- 发布包 `dsh-acp-outbound-0.2.5.tgz`；desktop profile 已更新，完整重启 DSH 后加载完成。

## 桌面 GUI 实机确认

2026-12-18 20:54–20:56，在完整重启后的桌面宿主（PID 34468，加载 0.2.5）中完成最终验收：发送三升/五升量四升水的问题后，界面顶部显示“已完成，用时20秒”，下方显示正确的量水步骤正文和 DSH 原生折叠的“已完成分析”行，点击可展开完整思考。对应持久 `assistant/message` 的 reasoning 为 831 字、text 为 381 字；流包含 71 条思考增量与 92 条正文增量，以完整 `block-end` 和 `finish` 收尾，无任何 `tool-call` 块，`turn/end` 状态为 `completed`。

运行期间底部仍有 DSH 通用计时条；首个真实思考增量到达后会额外出现独立的“思考”行与流式预览，正文随其后出现。完成后 DSH 按原生默认折叠过程，点击“已完成分析”或相应的“思考”行可查看全文。

## 升级

1. 在桌面版 DSH 中安装附件 `dsh-acp-outbound-0.2.5.tgz`，或使用支持的 profile 安装命令装入 `desktop` profile。
2. 完整退出并重新打开 DSH，使新插件代码生效。
3. 新建或继续对话，选择 `Hermes ACP` 预设，并在模型选择器选择提供方 `hermes` → 模型 `hermes`。

## 发布资产

- `dsh-acp-outbound-0.2.5.tgz`（47,712 字节）
- SHA-256：`27b43e659bdad4c53aee1bb5a2156ad1d0f2c17f538e11087a792b17e3812bd3`
