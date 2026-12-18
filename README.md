# dsh-acp-outbound

让桌面版 DeepSeek Harness（DSH）作为 **ACP 客户端（出站方向）** 驱动其他兼容 Agent Client Protocol v1 的智能体。DSH 可把 Hermes 当作主对话模型使用，在生成期间实时显示流式文本、思考与远端工具进度；也可通过工具把一次性任务委派给远端 ACP agent。通过 OpenSSH + Tailscale 连接远端 `hermes acp`，ACP JSON-RPC 走 stdio，不暴露公网端口。

> 当前版本 `0.2.5`，独立自研仓库，尚未发布 npm。已完成真实 Hermes 1.0.3 + Tailscale SSH 隧道的端到端验收与桌面 GUI 实机确认。自动化测试使用仓库内的模拟 ACP v1 代理覆盖协议、资源控制与主对话流式适配，见 [`MAIN-CONVERSATION-ACCEPTANCE.md`](docs/MAIN-CONVERSATION-ACCEPTANCE.md)、[`REAL-HERMES-ACCEPTANCE-20261218.md`](docs/REAL-HERMES-ACCEPTANCE-20261218.md)。`0.2.5` 是 `0.2.1` 之后连续修复的汇总发布：正文与思考结束块完整落盘、远端工具进度非执行化、只发送真实用户消息、思考与正文增量在生成期间实时交付，见 [`RELEASE-0.2.5.md`](docs/RELEASE-0.2.5.md)。

## 为什么另写一个

| 方向 | 现有实现 | 本插件 |
|---|---|---|
| 外部客户端驱动 DSH | 官方 `@deepseek-ai/dsh-acp`，`dsh --profile acp`，stdio 服务端 | 不动它，方向不同 |
| 官方子代理客户端 | `@deepseek-ai/dsh-subagent-acp`：本地子进程、一次性委派、仅回传最终文本 | 本插件同样精简，但提供可跨重启的命名会话、远端 cwd、更明确的超时/并发/输出占用上限和零运行时依赖 |
| 社区 Hermes 桥 | `dsh-hermes-acp`：专为 Hermes 设计，功能齐全但只面向 Hermes，默认自动批准编辑 | 本插件是通用 ACP 配置，SSH 只是 `command/args` 的一种用法；默认拒绝远端权限请求 |
| 社区 ACP 主对话插件 | `dsh-acp-client`：把主对话切换成 ACP Agent，带完整流式 UI，体积与耦合更大 | 自研轻量实现：0.2.0 起提供 `Hermes ACP` 主对话预设，同时保留 3 个委派工具；零运行时依赖 |

设计取舍见 [docs/DESIGN.md](docs/DESIGN.md)。

## 能力与工具

0.2.0 起提供两种用法：

1. **主对话模型（推荐）**：在 Agent/智能体预设中选择 `Hermes ACP`，再在输入框的模型选择器（或 `/model`）中选择提供方 `hermes` 与模型 `hermes`，DSH 主对话直接走 ACP，能看到流式文本、思考与远端工具进度。预设只决定 Agent 的插件组合，不会自动切换模型。provider id 为 `acp-<agentId>`，模型 id 为 `default`，显示名默认取 agent 的 `name` 或 `id`。
2. **工具桥**：保留 `acp_run` / `acp_chat` / `acp_sessions`，用于让 DSH 主模型临时委派任务。

只注册 3 个模型可见工具，数量不随配置的 agent 数量增长：

| 工具 | 用途 | 占用控制 |
|---|---|---|
| `acp_run` | 一次性自包含任务：新建 ACP 会话，结束后立刻关闭子进程和会话 | 每次都是新进程，不保留上下文；仅回传最终 assistant 文本 |
| `acp_chat` | 命名多轮对话：热子进程复用；空闲回收或重启后尝试 `session/load`；不支持则新建会话；`reset:true` 重新开始 | 子进程总数受限；空闲回收；只保存会话映射，不保存对话内容 |
| `acp_sessions` | `list` / `status` / `close` / `delete` 查看或清理状态 | 从不启动子进程；`delete` 只删本地映射与本地子进程，不删除远端 Hermes 数据 |

两种模式分别处理呈现：

- **主对话模式**：ACP 更新实时映射为 DSH `StreamChunk`，可见流式文本、思考、远端工具进度与权限请求摘要。远端工具由 Hermes 自己执行；插件只把 `tool_call`/`tool_call_update` 显示为非执行性的思考说明，不产出 DSH `tool-call` 块。
- **工具桥模式**：`acp_run`/`acp_chat` 只把受限的最终文本与 `activity` 计数交给 DSH 模型，不把思考/工具正文塞进工具结果。

## 安装（桌面版 DSH）

本仓库无运行时 npm 依赖，Node 要求 `>=20`（开发测试使用 Node 24）。

先在插件目录自检和打包：

```powershell
cd <PLUGIN_DIR>
npm test
npm run check
npm pack
```

安装到桌面版 profile 时注意：

- DSH 桌面版是解包后的 `0.3.0-rc.4`。`desktop` profile 由 Electron 独占，公开 npm CLI 的 `dsh plugin --profile desktop add ...` 可能被拒绝；应使用桌面随包 CLI 包装器或应用内插件入口，并先备份 `~/.dsh/profiles/desktop`。
- 也可以先在隔离 profile 验证，再装到 `desktop`。`desktop` profile 已安装 0.2.5；从 0.2.4 更新前的备份在 `~/.dsh/backups/dsh-acp-outbound-0.2.4-desktop-pre-0.2.5-20261218`。
- 安装后需重启/重新加载 DSH 才会挂载插件行 `acp-outbound`。

## 配置

二选一：

1. **配置文件（推荐）**：`~/.dsh/acp-outbound.json`（Windows 通常是 `C:\Users\<用户名>\.dsh\acp-outbound.json`）；可用环境变量 `DSH_ACP_OUTBOUND_CONFIG` 指向别的路径。配置在插件加载时读一次，修改后需重启/重新加载。
2. **profile 行内配置**：在 `cordis.patch.yml` 给 `acp-outbound` 行提供非空 `config`。行内配置优先，此时不再读取配置文件。

完整示例见 [examples/acp-outbound.example.json](examples/acp-outbound.example.json)。最小远端 Hermes 配置：

```json
{
  "agents": {
    "hermes": {
      "command": "ssh",
      "args": [
        "-T",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=10",
        "hermes-box.tailnet-name.ts.net",
        "hermes", "acp", "--accept-hooks"
      ],
      "cwd": "/home/you/work",
      "permission": "deny",
      "timeoutMs": 900000
    }
  }
}
```

要点：

- `command` / `args` 是 **DSH 所在机器\*\*要启动的进程。`ssh` 通过 Tailscale 网络到另一台机器，再在远端执行 `hermes acp --accept-hooks`；ACP 的 JSON-RPC 走该 SSH 子进程的 stdin/stdout，不需要 Tailscale Funnel，也不需要暴露 HTTP 端口。
- `cwd` 是传给 ACP `session/new`（以及 `session/load`）的 **Agent 机器上的工作目录**，原样传递、必须已存在且为绝对路径。它不是`ssh` 进程的工作目录；如需改后者用可选的 `spawnCwd`。
- `permission` 默认 `"deny"`（别名 `"reject"`）。远端通过 `session/request_permission` 请求权限时，本插件自动回复 `cancelled`。只有显式设为 `"allow"` 才会选择第一个 `allow_once`/`allow_always` 选项；这仍不是人工确认对话框。请在可信 agent 上、先用非生产目录评估后开启。
- `env` 可选，是叠加在已清理凭据的父环境上的显式变量。父进程里形如 `*API_KEY*`、`*TOKEN*`、`*SECRET*`、`*PASSWORD*`、`*CREDENTIAL*` 和 `DSH_*` 的变量不会隐式传给子进程；`PATH`、`SSH_AUTH_SOCK`、`HOME`/`USERPROFILE` 等传输必需项保留。明确写进 `env` 的值会生效，注意配置文件本身不要提交真实密钥。
- 默认 agent 是 `agents` 的第一个键；可用顶层 `defaultAgent` 指定。工具参数 `agent` 可显式选择。
- 本插件只实现 ACP v1 的文本提示词子集：`initialize`（不声明额外客户端能力，不实现 `authenticate`）、`session/new`、`session/load`（仅当 agent 公告 `loadSession: true`）、`session/prompt`、`session/cancel`、`session/update` 中的 `agent_message_chunk` 文本折叠、`session/request_permission`。

### 远端前提（Tailscale + SSH）

1. Hermes 机器与 DSH 所在机器处于同一 tailnet，在线且 MagicDNS 名称可解析。可用工具：`tailscale status`。
2. 远端 OpenSSH 或 Tailscale SSH 接受 DSH 所在机器的无交互登录：`ssh -T -o BatchMode=yes <MagicDNS名> "hermes --version"` 能直接返回且不要求密码/口令。`known_hosts` 需已包含远端主机键；本插件不会提示输入密码。
3. 远端 `hermes acp` 子命令可用；Hermes 的 ACP 是 stdio 协议，由 SSH 承载。
4. Tailnet ACL 只允许 DSH 所在机器到 Hermes 主机的 SSH；不要为它开公网端口或 Funnel。

真实 Hermes 隧道已验收：SSH 本地 `<SSH_HOST>:<SSH_PORT>` 转发到远端，强制命令进入 `hermes acp`，并已完成 initialize、一次性任务与命名多轮会话测试。见 [`REAL-HERMES-ACCEPTANCE-20261218.md`](docs/REAL-HERMES-ACCEPTANCE-20261218.md)。

## 资源占用控制

所有上限都有默认值，可按需调小。顶层值作用于全部 agent；agent 自己的 `timeoutMs`、`idleMs`、`maxOutputBytes`、`eofGraceMs`、`killGraceMs` 可覆盖顶层。

| 配置键 | 默认 | 约束 |
|---|---:|---|
| 工具数量 | 3 | 固定 3 个工具，不按 agent 数量复制 schema |
| `maxOutputBytes` | `32768` | 最终 assistant 文本按 UTF-8 字节封顶；超限返回 `truncated:true`，不切坏多字节字符。仅保留上限内的文本，丢弃部分只计数 |
| `maxPromptBytes` | `65536` | 单次提示词字节上限，超限在本地拒绝，不启动子进程 |
| `maxConcurrent` | `2` | 同时存活的本地 ACP 子进程上限（含一次性和命名会话）；有忙会话且没有空闲子进程可回收时返回 `acp_busy`，不排队堆积 |
| `idleMs` | `600000` | 命名会话空闲多久回收子进程；`0` 关闭空闲回收。回收后映射仍保留，下次调用冷恢复 |
| `maxSessions` | `32` | 本地保存的会话映射上限，超出按最近使用时间淘汰最旧的非忙映射，并关闭其空闲子进程 |
| `timeoutMs` | `300000` | 每轮提示词默认超时；调用参数 `timeout_s` 只能缩短，不能放大；启动/会话建立另有上限 |
| `startupTimeoutMs` | `30000` | spawn + `initialize`，以及 `session/new`、`session/load` 的上限 |
| `cancelGraceMs` | `2000` | 超时或取消时先发 `session/cancel`，等待 agent 合作停稳的宽限 |
| `eofGraceMs` / `killGraceMs` | `1500` / `1000` | 正常关闭先关 stdin 等退出；超过则终止/强杀并等待进程退出 |
| `maxFrameBytes` | `4194304` | ACP stdout 单帧 JSON 上限，防止异常大行无限占内存 |
| `maxStderrBytes` | `4096` | 每个子进程只保留 stderr 尾部环缓冲，且仅用于错误诊断 |
| `permission` | `"deny"` | 默认拒绝远端权限请求；显式 `"allow"` 才自动放行 |

进程占用要点：

- `acp_run` 每次任务 spawn 一个新进程，完成后关闭；不在后台保留轮询定时器。
- `acp_chat` 空闲子进程有上限且可回收；插件卸载/DSH 退出时 `ctx.effect` 清理关闭所有子进程。
- 取消调用通过 `exec.signal` 传播：发 ACP `session/cancel`，宽限内不结算则杀进程并等待退出，随后工具才以 `AbortError` 结算。
- 只保存 `~/.dsh/acp-outbound/sessions.json`（或配置 `stateDir`）：`name`、`agentId`、`sessionId`、`cwd`、时间戳；**不保存提示词、回答文本或工具输出**。写入用同目录临时文件后原子重命名。
- 额外 token 占用只有 3 个工具 schema 与每次调用的最终结果 JSON；远端思考/工具详情不会回流到 DSH 上下文。

## 本地开发与测试

```powershell
npm test        # 36 个自动化用例，内置模拟 ACP 代理，无外部网络/真实模型调用
npm run check   # 入口与核心模块语法检查
npm pack        # 校验打包清单
```

测试覆盖：配置缺省与拒绝非法上限、UTF-8 截断、环境清理；一次性往返与子进程关闭；热复用、手动关闭、冷 `session/load` 恢复、拒绝 load 后回退新会话、映射持久化；权限默认拒绝/显式允许；输出字节上限；超时宽限后强杀；`AbortError` 清理；并发忙拒绝；空闲回收；`maxSessions` LRU 淘汰；进程异常退出与脏 stdout；参数校验与删除/重置；以及通过插件入口的 3 工具注册和执行。主对话另有 7 项回归，覆盖结束块权威完整文本、远端工具进度不进本地执行链、筛选真实用户消息和增量实时交付。

此外已用桌面 `0.3.0-rc.4` 的 `@deepseek-ai/dsh-tools` 导出函数 `assertSupportedJsonSchema` 与 `projectToolSchema` 离线校验上述 3 个工具的参数、输出 schema 和投影结果；真实 DSH 宿主中已挂载并调用验证。

模拟代理在 `test/fixtures/mock-acp-agent.mjs`，支持 `HANG`、`SLOW:<ms>:<text>`、`LARGE:<n>`、`PERMISSION...`、`EXIT`、`BADJSON`、`MOCK_ACP_IGNORE_CANCEL=1`、`MOCK_ACP_REJECT_LOAD=1`、`MOCK_ACP_NO_LOAD=1` 等测试行为；它不是可用模型，不要在真实配置中指向它。

## 明确的限制与未验项

- 提示词本体仍是文本；不直接把 DSH 的图片/内嵌资源转成 ACP 图片块，但 Hermes 实测已公告 `promptCapabilities.image:true`。MCP servers 已可随每个 ACP 会话下发：在 agent 配置中写 `mcpServers`（stdio 的 `command/args/env` 或 HTTP 的 `url/headers`），会原样传给 `session/new` / `session/load`。客户端文件系统、终端、`authenticate`、模式切换等扩展能力仍未实现。
- 工具桥 `acp_run`/`acp_chat` 不呈现远端流式输出、工具卡或思考正文，只返回最终文本与有界 `activity` 计数；主对话模式已呈现流式文本、思考、远端工具进度说明与权限请求摘要，但不提供原生工具卡或人工逐项审批 UI。
- 远端权限由 agent 配置的 `deny`/`allow` 策略自动回答，没有人工逐项确认。
- 远端上下文能否跨重启延续取决于远端 ACP 实现是否支持 `session/load`；失败时按设计回退新会话并丢失旧上下文，返回 `fresh:true`、`resumed:false`。
- 若 `session/cancel` 后 agent 不结算，会升级到终止子进程；远端自身是否会继续运行取决于其收到 EOF/断开后的行为。
- 已完成真实 Hermes 1.0.3 + Tailscale SSH 隧道的工具桥端到端验收。`0.2.1` 验证 provider 注册与流式往返；`0.2.2` 验证正文结束块完整；`0.2.3` 验证远端工具不进入本地执行链；`0.2.4` 验证只发送真实用户消息；`0.2.5` 实测思考增量在整轮完成前约 10 秒已逐个交给下游，完整结束块与正文随后正常到达。完整重启桌面宿主后，真实 GUI 已确认整轮约 20.154 秒，最终显示正确正文与 DSH 原生可展开的“已完成分析”思考行。
