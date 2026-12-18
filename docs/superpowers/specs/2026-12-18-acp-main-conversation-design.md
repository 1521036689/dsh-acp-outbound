# 设计：让 Hermes 成为 DSH 主对话模型（B 方案）

日期：2026-12-18。状态：已获用户授权按 B 自主推进。

## 意图

现在 `dsh-acp-outbound` 是工具桥：DSH 主模型调用 `acp_run/acp_chat`，Hermes 最终文本回到工具结果。用户希望“像在 DSH 用正常模型一样”：在主对话选择 Hermes 预设，看到流式文本、思考、工具调用，而不是一次性工具结果。

## 目标

- 在 DSH 主对话中提供一个 Hermes ACP agent preset。
- 把 ACP `session/update` 映射为 DSH `StreamChunk`：文本、思考、工具调用、权限请求。
- 保留现有三个工具作为委派入口，不破坏已验收能力。
- 复用 0.1.1 的 ACP stdio/SSH 传输、配置、会话与资源控制。
- 保持零运行时 npm 依赖；只依赖 DSH 提供的 peer 服务。

## 非目标

- 不实现图片提示词到 ACP 图片块的转换。
- 不实现 HTTP/WebSocket ACP transport；继续使用本机子进程 stdio（SSH 由 `command/args` 承担）。
- 不重写社区 `dsh-acp-client` 的完整生态（更新器、子代理镜像、后台任务等）。
- 不改变现有工具的返回契约。

## 方案比较

1. **仅增强工具 verbose**：改动小，但仍是工具调用，没有主对话流式体验；不满足目标。
2. **LLM adapter + preset（采用）**：把 Hermes 注册为 DSH provider，主对话直接走 ACP；能呈现思考、工具调用和流式文本。代价是项目级改动，需要 host 侧 adapter 与 client 侧呈现。
3. **对话模式工具**：受工具结果渲染限制，无法做到真正流式；放弃。

## 结构

- `src/main/adapter.js`：继承 `LlmAdapter`，实现 `providerInfo/listModels/resolveModel/stream`。`stream()` 产生 `StreamChunk`。
- `src/main/turn.js`：一个 DSH session 对应一个 ACP session。把 DSH `GenerateOptions.messages` 的用户文本转成 ACP prompt；把 ACP 更新映射为 `text-delta`、`reasoning-delta`、`tool-call-delta`、`block-end` 与 `finish`。
- `src/main/permissions.js`：把 ACP `session/request_permission` 映射为 DSH 呈现/自动策略；默认沿用 agent 的 `permission` 配置，同时把请求记录到流中，便于 UI 显示。
- `src/client.js`：注册 agent preset（id `hermes-acp`），并把 ACP 工具卡、思考与权限事件接到 DSH 现有 client UI 插槽；若插槽不可用，降级为文本块。
- `cordis.patch.yml`：新增 adapter 行、preset 行与 client 行，仍保留 `acp-outbound` 工具行。

## 资源边界

- 每个 DSH agent session 最多一个 ACP 子进程；子进程空闲回收沿用 `idleMs`。
- 每个 ACP 轮次沿用 `timeoutMs` 和 `cancelGraceMs`；取消通过 `exec.signal` 转 ACP `session/cancel`。
- 思考、工具调用、命令标题均逐条限长；总轮次输出仍受 `maxOutputBytes` 治理。
- provider 不声明图片输入；工具 schema 不进入 ACP prompt（Hermes 自行拥有工具）。

## 验收

- 单元测试：消息转换、块映射、finish 映射、权限自动应答、取消、会话复用。
- 真实 DSH 宿主：隔离 profile 中 `llm.listProviders()` 包含 Hermes provider，`agentPresets` 包含 `hermes-acp`。
- 桌面 rc.4：安装并重启后可见 preset；主对话选择后能流式返回 Hermes 输出。
- 真实验收记录写入 `docs/MAIN-CONVERSATION-ACCEPTANCE.md`。
