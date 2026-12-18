# 0.2.3：远端 Hermes 工具只展示进度，不再交给 DSH 本机执行

## 现象

0.2.2 能显示正文，但 Hermes 使用工具时，DSH 会话出现多张红色工具错误卡，例如：

```text
Error: unknown tool "terminal: ls -la ~/.hermes/workspace/re-notes/ ..."
ToolNotFoundError / UNKNOWN_TOOL
```

## 根因

ACP `session/update` 中的 `tool_call` 与 `tool_call_update` 是通知：远端 agent 已在它自己的运行环境中发起并执行工具。插件旧实现却把它们翻译成 DSH `tool-call-delta` 与 `tool-call` 内容块，还把 ACP 的人类可读标题（含命令摘要）当作工具名。

DSH 把模型输出中的 `tool-call` 当作本地待执行调用；即使 `finish` 是 `stop`，agent loop 仍会依次调用这些工具。结果 Hermes 的远端工具实际已执行并返回结果，DSH 又在 Windows 本机尝试调用名为 `terminal: ...`、`execute_code: ...` 的工具，全部报 `UNKNOWN_TOOL`。

真实桌面会话 `session-8788dea0-3024-42e1-a251-55aa17db29f2` 的第 7 轮记录了 14 个这样的本地 `tool/call`，每个均返回 `ToolNotFoundError`；同时 Hermes 最终正文已正确包含它读取远端文件与检查状态后的结果。

## 修复

`src/main/turn.js` 不再生成任何 `tool-call-delta`、`tool-call` 开始块或结束块。

- `tool_call` 与 `tool_call_update` 改为独立 `reasoning` 进度说明，例如 `[Hermes 远端工具] terminal: echo ... · 已发起`、`↳ 已完成`。
- 同一 `toolCallId` 的状态更新累积在同一说明块；`completed`/`failed` 时以完整累积文本关闭；流结束时关闭未结算块。
- 标题经空白规范化和 240 字符上限处理；工具正文与执行仍完全留在远端。
- 正文、主思考的结束块继续使用 0.2.2 的完整累积内容，不改变权限请求处理。

## 验证

- 回归测试先改预期并确认失败：旧实现仍产出 `tool-call-delta` 与可执行 `tool-call` 块；修复后 `test/main.test.mjs` 6/6、全套 `npm test` 35/35、`npm run check` 通过。
- 实测真实 Hermes 工具载荷：`tool_call` 带 `toolCallId`、`title`、`kind:"execute"`、内容数组；后续 `tool_call_update` 带同一 ID 与 `status:"completed"`。
- 用真实 Hermes 执行“只调用一次 terminal 运行 echo acp_tool_probe_0213”并交给桌面 `@deepseek-ai/dsh-llm@0.3.0-rc.4` 原生 `BlockAssembler`：原始工具通知 1 次 `tool_call` + 1 次 `tool_call_update`；转换后组装块仅为 `reasoning, reasoning, text`；`hasExecutableToolCall=false`；最终正文包含 `acp_tool_probe_0213`，`finish.kind="stop"`。
- 发布包 `dsh-acp-outbound-0.2.3.tgz`；desktop profile 已更新，完整重启 DSH 后加载。

## 呈现边界

Hermes 的远端工具仍由 Hermes 自己执行，结果进入其后续推理和最终回复。DSH 中显示的是非执行性的“Hermes 远端工具”进度说明，不是可点击的原生工具卡，也不会把远端命令或输出注入 DSH 的本地工具执行链。
