# 对话总结与交付状态（2026-12-18，0.2.0 发布时点）

> 本文是 0.2.0 发布时点的历史交付记录。当前版本、安装与模型选择说明以 README 和 [`RELEASE-0.2.1.md`](RELEASE-0.2.1.md) 为准；其中记录的桌面主对话可用性随后由 0.2.1 的 adapter 回退修复补齐。

## 交付目标

为桌面 DSH 自研并安装一个出站方向 ACP 插件 `dsh-acp-outbound`：让 DSH 作为 ACP 客户端通过 stdio/SSH/Tailscale 驱动远端 Hermes 等智能体，同时把工具数量、输出、进程、会话和权限的占用控制在明确边界内。

## 结果概览

- 公开仓库：`https://github.com/1521036689/dsh-acp-outbound`
- 默认分支：`main`
- 功能分支：`feat/outbound-acp-bridge`
- 当前版本：`0.2.0`
- 仓库目录：`<PLUGIN_DIR>`
- 发布包：`<PLUGIN_DIR>\dsh-acp-outbound-0.2.0.tgz`
- 已安装到本地桌面 `desktop` profile，并启动桌面应用以加载插件。
- 桌面 profile 安装前备份：`<DSH_HOME>\backup\desktop-pre-acp-outbound-020-20261218`

## 关键代码

- `index.js`：DSH 插件入口，注册 3 个工具并在卸载时关闭所有子进程。
- `src/acp-client.js`：ACP v1 stdio 客户端，支持 initialize、session/new、session/load、session/prompt、session/cancel、权限请求自动应答、stdout 分帧、字节上限、超时与分阶段强杀。
- `src/manager.js`：agent、命名会话和 live 子进程池管理，支持一次性运行、热复用、冷恢复、闲置回收、LRU 淘汰、并发闸和错误结果格式化。
- `src/config.js`：严格配置校验和默认值，配置文件优先顺序为行内 patch → `$DSH_ACP_OUTBOUND_CONFIG` → `$DSH_HOME/acp-outbound.json`。
- `src/tools.js`：固定 3 个工具 `acp_run`、`acp_chat`、`acp_sessions`。
- `src/collector.js`、`src/text.js`：UTF-8 安全截断，只保留上限内文本。
- `main.js`、`src/main/adapter.js`、`src/main/turn.js`：0.2.0 新增主对话 LLM adapter，把 Hermes 注册为 `acp-<agentId>` provider，支持流式文本/思考/工具调用。

## 本轮修复的代码 bug

提交 `4560ae9`：

1. `failureResult()` 在未传 `startedAt` 时返回 `elapsedMs: 0`，避免 `Date.now() - undefined` 产生 NaN 并进入工具结果对象。
2. `AcpClient.prompt()` 在缺少非法 `timeoutMs` 时立即拒绝，不再把 `NaN` 传入 `setTimeout`，避免异常超时路径。
3. `manager._promptEntry()` 不再在并发结束后无条件覆盖 `busy`：若另一个调用已经接管该会话条目，本调用不会错误地把它标记为空闲并调度回收。
4. `manager.chat()` 修复同名会话并发启动时的所有权竞态：只保留一个 live 子进程，输掉竞态的新进程被关闭，会话映射和调用结果对齐实际 owner。

回归：`npm run check` 通过；`npm test` 25/25 通过（当时版本）。

### 0.1.1 补齐「限制前两项」

1. 提示词与 MCP：工具参数仍保持文本，但 agent 配置新增 `mcpServers`，支持 stdio（`command/args/env`）与 HTTP（`url/headers`）声明，原样传给 `session/new` 与 `session/load`。真实 Hermes 已公告 `promptCapabilities.image:true`，但 DSH 图片块到 ACP 图片块的转换仍未实现。
2. 活动摘要：保留有界 `activity` 计数（thought/tool/tool-update/command），不保留其文本；DH 上下文不接收远端思考、工具卡或命令正文。流式 UI/审批 UI 仍未实现。

回归：`npm test` 29/29 通过（当时版本）。隔离 `web` profile 加载 0.1.1 后，三个工具仍注册成功，`acp_sessions(status)` 调用成功。

### 0.2.0 主对话模式

- 新增 `Hermes ACP` agent preset 与 `acp-<agentId>` LLM provider。
- `llm.stream()` 真实宿主验证输出文本、思考、工具调用、finish 的标准 DSH chunk。
- `npm test` 33/33 通过；桌面 `desktop` profile 已升级到 0.2.0 并重启。
- 见 [`MAIN-CONVERSATION-ACCEPTANCE.md`](docs/MAIN-CONVERSATION-ACCEPTANCE.md)。

## 验收摘要

### 模拟 ACP agent

在隔离 profile 中真实启动 DSH 宿主，`ctx.tools.getAll()` 中出现三个工具；通过真实工具流水线调用：

- `acp_sessions(status)` 返回默认 agent、限制和 live 状态。
- `acp_run` 返回 `fresh:true` 和模拟 agent 的最终文本。
- `acp_chat` 第一次创建会话，第二次 `reused:true` 且 sessionId 不变。
- `acp_sessions(list)` 返回保存的命名会话。

见 [`LIVE-ACCEPTANCE-20261218.md`](docs/LIVE-ACCEPTANCE-20261218.md)。

### 真实 Hermes ACP

配置：`<DSH_HOME>\acp-outbound.json`。

- SSH：`<SSH_HOST>:<SSH_PORT>`，私钥 `<SSH_DIR>\<SSH_KEY>`，`BatchMode=yes`，`permission:"allow"`。
- 强制命令脚本已能启动 Hermes ACP。
- ACP initialize 响应：`hermes-agent 1.0.3`，协议 1，`loadSession:true`。
- 真实 `acp_run` 回答了自我介绍问题。
- 真实 `acp_chat` 第一轮记住数字 42，第二轮返回 `42`，`reused:true`，同一 sessionId。
- 真实 `acp_sessions(list)` 返回 `real-hermes`，`live:true`。

见 [`REAL-HERMES-ACCEPTANCE-20261218.md`](docs/REAL-HERMES-ACCEPTANCE-20261218.md)。

## 安装到桌面版

使用桌面随包 CLI 安装修复后的 tgz：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& '<DESKTOP_EXE>' `
  --expose-internals `
  '<DESKTOP_CLI>' `
  plugin --profile desktop add '<PLUGIN_DIR>\dsh-acp-outbound-0.2.0.tgz' `
  --allow-build=dsh-acp-outbound --config.confirmModulesPurge=false
```

安装结果：

- `dependencies["dsh-acp-outbound"] = "file:D:/project1/dsh-acp-outbound/dsh-acp-outbound-0.2.0.tgz"`
- `dsh.profile.bundles` 包含 `dsh-acp-outbound`
- 已启动桌面应用，进程存在。
- 桌面 GUI 中选择 `Hermes ACP` 预设做人工端到端体验待补充；host 侧真实 `llm.stream()` 已通过。

## GitHub 发布

- 仓库创建成功，公开可访问。
- 功能分支和 main 当前指向主对话模式提交 `54100dd`（本文审计修订后将产生新提交）。
- PR #1 曾创建，但合并 API 遇到网络错误；随后通过 `git push --force-with-lease` 将完整仓库历史同步到 `main`，因此公开默认分支已经包含最终代码。
- 若仍需要 PR 页面显示 merged 状态，可在网络恢复后单独处理；代码发布本身已完成。

## 临时文件与清理原则

本轮不删除以下内容：安装包、回滚备份、验收记录、GitHub 工作副本、隔离 profile 配置。临时探针文件和明确的测试临时目录应清理；删除前必须确认绝对路径。

## 后续建议

1. 在桌面 GUI 开新会话，询问“列出当前 ACP 工具状态”或直接让模型调用 `acp_sessions(status)`，确认模型自主 function calling 正常。
2. 若桌面会话异常，按备份 `desktop-pre-acp-outbound-20261218-1719` 回滚。
3. 后续版本可考虑增加更细粒度的授权确认、流式输出投影和真实 Hermes 冷恢复验收。
