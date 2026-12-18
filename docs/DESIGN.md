# 设计说明：出站 ACP 工具桥（v0.1.0 历史基线）

日期：2026-12-18。范围：DSH 作为 ACP 客户端操控其他 ACP 智能体的工具桥基线；不修改 DSH 宿主。**这是 0.1.x 的历史设计文档；0.2.0 起主对话模式见 [`设计说明`](docs/superpowers/specs/2026-12-18-acp-main-conversation-design.md) 与 [`验收记录`](docs/MAIN-CONVERSATION-ACCEPTANCE.md)。**

## 目标与非目标

目标：

- 让桌面 DSH 当前会话的模型把子任务委派给远端（或同机）ACP agent，最终文本回到 DSH 对话。
- 客户端到远端用已有 Tailscale 私网提供网络，SSH 承载 ACP 的 stdio，不增加监听端口。
- 以很小的固定上下文占用换取外部能力：只注册 3 个工具，只回传最终文本。
- 对进程、内存、输出、会话映射、超时与取消做明确上限。

非目标：

- 不做 ACP 服务端（官方 `dsh-acp` 已覆盖）。
- 不接管 DSH 主对话的 LLM 路由与 UI 流式渲染（`dsh-acp-client` 走的是较重路线）。
- 不实现 Hermes 专属 API、TUI gateway、MCP 或每个 agent 的专用适配层。
- 不保存/训练对话内容，不在远端做删除。

## 方案取舍

1. **直接依赖官方 `@deepseek-ai/dsh-subagent-acp`**：干净但定位是一次性子代理，只支持本地工作区，不能保留可恢复命名会话；且桌面 rc.4 未预装它。放弃直接依赖，但吸收其“只收集已提交 `agent_message_chunk` 文本、权限自动应答、stdio NDJSON、EOF 优先停稳”的做法。
2. **主对话 LLM 适配器路线（类 `dsh-acp-client`）**：体验最完整，但要重做模型适配、会话、权限、UI 插槽与更新器，占用和兼容面大。当前任务不需要替换 DSH 自己的模型，放弃。
3. **小型 host 工具桥 + 自研最小 ACP v1 stdio 客户端（采用）**：零运行时 npm 依赖；3 个工具；纯 Node `child_process` 管道；用配置描述任意 ACP 命令，SSH 只是 `ssh -T ... hermes acp`。较社区 `dsh-hermes-acp` 更通用，且默认拒绝远端权限、占用上限更细。

已知代价：没有流式 UI；协议只覆盖所需子集；桌面 rc.4 实机装载与真实 Hermes 兼容性待验收。

## 结构与取消/清理不变量

- `src/acp-client.js`：一个子进程一个 `AcpClient`。stdout 按换行分帧、单帧限长；过滤 `session/update` 只取当前 prompt 会话的 `agent_message_chunk`；权限请求同步应答；任何 prompt 超时/`exec.signal` 取消先发 `session/cancel`，在 `cancelGraceMs` 内不结算则 SIGTERM/SIGKILL 并等待退出后才结算工具。
- `src/manager.js`：配置、命名会话映射、live 子进程池与 slot 预约。`acp_run` 一次性 child 必关；`acp_chat` 热复用、空闲回收、冷恢复 `session/load`、失败回退 `session/new` 并更新映射；`acp_sessions` 只操作本地状态。
- `src/tools.js` / `index.js`：向 `ctx.tools` 注册原始 JSON Schema 工具定义；`ctx.effect` 清理所有子进程；配置可来自行内 `config` 或 `~/.dsh/acp-outbound.json`。
- `src/collector.js` / `src/text.js`：按 UTF-8 字节保留前缀，绝不切坏多字节字符；截断只记录总量。
- `src/config.js`：严格整数/字符串/权限校验与默认值，非法上限直接拒绝加载插件。

## 资源预算与失败模型

默认：2 个并发子进程、32 个保存会话、10 分钟空闲回收、300 秒轮次超时、30 秒启动超时、32 KiB 文本输出、64 KiB 提示词、4 MiB 协议帧、4 KiB stderr 环缓冲。错误统一返回紧凑 JSON `{ok:false,error:{code,message,...}}`；调用被取消时按 DSH 约定抛出 `AbortError`。可预期的传输/RPC/超时失败不崩溃 DSH。

## 验收

`npm test` 的 23 个用例以模拟 ACP 代理验证上述历史基线行为，另有语法检查与 `npm pack` 清单校验。本文属于 0.1.x 历史设计，不代表当前验收状态。当前已完成真实 Hermes、Tailscale SSH、桌面 rc.4 安装加载与主对话模式验收，见 [`REAL-HERMES-ACCEPTANCE-20261218.md`](docs/REAL-HERMES-ACCEPTANCE-20261218.md)、`docs/MAIN-CONVERSATION-ACCEPTANCE.md` 与 `docs/FINAL-SUMMARY-20261218.md`。
