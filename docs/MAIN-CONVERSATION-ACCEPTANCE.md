# 主对话模式验收（B 方案，2026-12-18）

## 目标

把 Hermes 从"工具桥被调用"升级为"DSH 主对话模型"：在 DSH 里像选择普通模型一样选 Hermes，看到流式思考、工具卡和文本。

## 实现

- `main.js`：host entry，注册 `acp-<agentId>` LLM provider。
- `src/main/adapter.js`：基于 DSH `LlmAdapter` 的适配器，按 DSH session 复用 ACP 子进程与会话。
- `src/main/turn.js`：ACP `session/update` → DSH `StreamChunk` 实时映射（文本、思考、工具调用、权限请求、finish）。
- `cordis.patch.yml`：新增 `acp-main-adapter`、`preset-hermes-acp`，保留原三个工具。

## 验证

`npm run check` 通过；`npm test` 33/33 通过（含消息转换、流式块映射、adapter provider/model、无用户提示词拒绝）。

隔离 `web` profile（0.2.0）真实 DSH 宿主：

- `llm.listProviders()` 包含 `acp-mock`。
- `llm.listModels('acp-mock')` 返回 `default` 模型。
- `llm.stream()` 输出 chunk 序列：`block-start, reasoning-delta, block-start, tool-call-delta, block-start, text-delta, text-delta, block-end×3, finish(stop)`。
- 最终文本来自真实 ACP 往返：`echo(sess-...): hello main conversation`。

## 桌面

- 桌面 `desktop` profile 已升级到 0.2.0，备份 `<DSH_HOME>\backup\desktop-pre-acp-outbound-020-20261218`。
- 已重启桌面应用加载 0.2.0。
- 尚需在桌面 GUI 中选择 `Hermes ACP` 预设做人工端到端体验验收。

## 边界

- provider 目前只声明文本输入；不转换 DSH 图片块。
- 0.2.0–0.2.2 曾把远端工具通知呈现为 DSH tool-call 块，0.2.3 已改为非执行性的 reasoning 进度说明；权限请求仍作为 reasoning 文本呈现，并按 agent 配置自动允许/拒绝。
- 主对话 provider 与工具桥并存，互不影响。

## 0.2.1 复验：桌面环境回归

桌面宿主不保证向插件注入 `DSH_INSTALL_DIR`。在隔离的真实 DSH `0.3.0-rc.4` 宿主中删除该变量与全局基类后，`0.2.0` 的入口未激活并报 `adapter.providerRetryPolicy is not a function`，与桌面模型选择器缺少 Hermes 的现象一致。

`0.2.1` 补全独立回退类的 DSH 默认契约后，在相同环境下复验通过：

- `llm.listProviders()` 返回 `acp-mock`。
- `llm.listModels('acp-mock')` 返回 `default`。
- `llm.stream()` 产出完整块序列，最终文本来自真实 ACP 往返，finish 为 `stop`。
- `npm test`：34/34 通过。

桌面使用仍要分别选择预设与模型；详见 [`RELEASE-0.2.1.md`](RELEASE-0.2.1.md)。

## 0.2.2 修复：结束块不得覆盖已流出的正文

真实桌面会话 `session-8788dea0-3024-42e1-a251-55aa17db29f2` 的第 3 轮中，ACP 已返回完整正文“你好。有什么我能帮你的？”，原始 `assistant/message` 也记录了对应的 `text-chunks`。旧实现发送的两个 `block-end.block.text` 均为空；DSH 原生 `BlockAssembler` 视结束块为权威值，最终落盘 `content` 为空的 reasoning 与 text 块，但 `finish.kind="stop"`，因此界面表现为思考后正常完成、没有回复。

`0.2.2` 累积实际发出的正文与思考增量，并以完整内容填写结束块。自动化回归锁住两类结束块；真实 Hermes + 原生 `BlockAssembler` 复验的最终正文非空，详见 [`RELEASE-0.2.2.md`](RELEASE-0.2.2.md)。

## 0.2.3 修复：远端工具不得进入 DSH 本地调度

桌面会话 `session-8788dea0-3024-42e1-a251-55aa17db29f2` 的第 7 轮在 0.2.2 下出现 14 个 `UNKNOWN_TOOL`：旧映射把 ACP `tool_call.title`（如 `terminal: ...`、`execute_code: ...`）当作 DSH 工具名并产生 `tool-call` 块，DSH agent loop 随即尝试在本机执行。ACP `tool_call` 与 `tool_call_update` 只是 Hermes 对自身工具执行状态的远端通知，Hermes 已完成真实工具调用并返回了包含结果的正文。

`0.2.3` 将远端工具通知改为独立的非执行性 `reasoning` 进度说明，完全不产出 `tool-call-delta` 或 `tool-call` 块。真实 Hermes 的 `terminal` 实测与原生 `BlockAssembler` 复验见 [`RELEASE-0.2.3.md`](RELEASE-0.2.3.md)。

## 0.2.4 修复：真实用户消息与运行时提醒分离

0.2.3 后观察到当前轮长时间仅有 DSH 通用“深度求索中，用时……”计时条；核对发现该轮没有收到任何助手增量，而前一轮 Hermes 回答的是 DSH 末尾注入的 PTC 环境提醒。真实输入、`runtime-context` 提醒、`ptc-mode` 提醒在 DSH 请求中都是 `role:"user"`，旧提取器误选最后一项。0.2.4 仅取最后一条 `source.kind==="user"` 的消息；真实 Hermes 复验收到 66 条思考增量与143条正文增量并正常结束，详见 [`RELEASE-0.2.4.md`](RELEASE-0.2.4.md)。

## 0.2.5 修复：思考增量边到边交出

0.2.4 的输入提取已正确，但桌面运行态仍只有计时条。进一步定位到 `streamAcpTurn` 在排空通知队列前先 `await client.prompt()`，把全程已到达的思考、正文和工具进度都缓存到整轮结算，UI 因而没有任何实时块。0.2.5 改为启动 prompt 后并发消费队列，首个真实 Hermes 思考增量在 **15506 ms** 交付、整轮 **25941 ms** 完成，证明边生成边交付成立。回归与说明见 [`RELEASE-0.2.5.md`](RELEASE-0.2.5.md)。
