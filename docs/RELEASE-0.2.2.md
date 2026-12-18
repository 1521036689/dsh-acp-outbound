# 0.2.2：修复主对话“思考后已完成但没有回复”

## 现象

在桌面 DSH 0.3.0-rc.4 选择 `Hermes ACP` 预设与 `acp-hermes/default` 后发送“你好？”，界面思考约 37 秒后显示已完成，正文为空。

## 根因

ACP 已正常返回正文。桌面会话的 `assistant/message` 原始流中含 `text-chunks`，内容为“你好。有什么我能帮你的？”；但紧随其后的 `block-end` 由插件硬编码为 `{ type: "text", text: "" }`，思考结束块同样是空字符串。

DSH `BlockAssembler` 把 `block-end.block` 当作权威最终值，覆盖按增量累积的草稿，因此正文与思考都变成空字符串，最终仍按 ACP 的 `end_turn` 映射为正常完成。

## 修复

`src/main/turn.js` 在发正文与思考增量时同步累积实际已发送的文本；结束时 `block-end.block.text` 写入完整累积内容。正文仍遵守 `maxOutputBytes`，只累积获准发出的 UTF-8 字节对应文本。权限请求摘要原本就带完整结束块，保持不变。

## 验证

- 先新增回归用例，修复前确认失败：结束块实际 `text` 为空，预期为完整累积文本。
- 修复后 `test/main.test.mjs` 6/6 通过；完整 `npm test` 35/35 通过；`npm run check` 通过。
- 用桌面自带 `@deepseek-ai/dsh-llm@0.3.0-rc.4` 的 `BlockAssembler` 对修复前的空结束块单独复核，组装结果确为 `[{ type: "text", text: "" }]`。
- 真实 Hermes 实跑一轮“你好”：收到 33 条 `agent_message_chunk`、33 个 `text-delta`，DSH 原生 `BlockAssembler` 组装出非空中文回复，`finish.kind` 为 `stop`；138 条 `agent_thought_chunk` 同样合成为完整思考文本。
- 发布包 `dsh-acp-outbound-0.2.2.tgz`；desktop profile 已更新，完整重启 DSH 后加载。
