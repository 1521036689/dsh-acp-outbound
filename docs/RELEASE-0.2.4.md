# 0.2.4：只把真实用户消息发给 Hermes，排除运行时注入提醒

> 后续更正（0.2.5）：本版修正输入提取是必要的，但“思考到达后会实时显示”的结论只验证了底层 ACP 原始增量，未覆盖生成器实际 `yield` 时机。生成器仍等整轮结束才取出队列，因此运行中只有计时条。实时交付由 0.2.5 修复，见 [`RELEASE-0.2.5.md`](RELEASE-0.2.5.md)。

## 现象

重启加载 0.2.3 后，桌面 ACP 对话的当前轮长时间只显示 DSH 通用运行状态“深度求索中，用时……”，看不到思考或正文；前一轮虽然最终有正文，但答非所问，Hermes 回复“收到。这是新会话的 PTC 环境重置提示，并非新任务”。

## 排查

- “深度求索中，用时……”来自 DSH 原生 `RunningStatus`，它只表达当前 Turn 仍在运行并按墙钟计时，不是 Hermes 的思考正文。当前挂起轮从 20:25:16 起没有收到任何 ACP 助手增量；整份会话日志最后一条仍是该轮 `user/message`，ACP 子进程 I/O 与 CPU 采样保持不变。
- 该轮之前的完成轮 `session-8788dea0-3024-42e1-a251-55aa17db29f2` 连续出现：`source.kind="user"` 的真实问题、`source.kind="runtime-context"` 的 `<system-reminder>`、`source.kind="ptc-mode"` 的 PTC 环境提醒。三者都是 `role:"user"`。
- `acpPromptFromMessages` 只检查 `role==="user"` 并从末尾取第一条，结果把最后注入的 PTC 提醒当成用户输入，真实问题完全没有发给 Hermes。这解释了前一轮的“环境提醒并非新任务”回答，后续重复请求又出现长时间无输出。

## 修复

`src/main/turn.js` 的 `acpPromptFromMessages` 新增 `source` 判定：只选择 `role==="user"` 且 `source.kind==="user"` 的真实人类消息；`runtime-context`、`ptc-mode` 等注入项跳过。无 `source` 的旧调用形态保留兼容。仍只发送最后一条真实用户文本，不携带更早的对话或工具桥结果。

## 验证

- 先加入带入注入提醒的回归用例，旧实现实际返回 `<system-reminder>ptc</system-reminder>` 而失败；修复后返回真实用户文本“second”。
- `test/main.test.mjs` 6/6、完整 `npm test` 35/35、`npm run check` 通过。
- 使用修正后的提取逻辑发起独立真实 Hermes 多步推理探针：`agent_thought_chunk` 首次到达为 **16988 ms**，`agent_message_chunk` 首次到达为 **17747 ms**，共收到 **66 条思考增量、143 条正文增量**，约 **20.842 秒**正常完成，块序列为 `reasoning → text → finish`。
- 发布包 `dsh-acp-outbound-0.2.4.tgz`；desktop profile 已更新，完整重启 DSH 后加载。

## 显示说明

修复后 Hermes 的思考才会重新进入 DSH 流。生成过程中，底部仍可能同时显示通用“深度求索中，用时……”计时条；实际思考到达后会成为独立的“思考”行。完成后 DSH 原生仍会把过程折叠，需要展开回合再点“思考”查看全文。
