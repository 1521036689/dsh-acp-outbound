# 隔离 profile 实机验收记录（2026-12-18）

> 历史记录：本文记录的是 0.1.0 阶段工具桥的隔离 profile 验收。当前版本为 0.2.0，桌面已安装并支持主对话模式；现状以 `docs/MAIN-CONVERSATION-ACCEPTANCE.md` 与 `docs/FINAL-SUMMARY-20261218.md` 为准。

## 环境

- 全局 DSH CLI：`0.3.0-rc.4`
- 隔离 profile：`web` 模板 → `C:\Users\Lenovo\.dsh\profiles\acp-outbound-test`（备份 `C:\Users\Lenovo\.dsh\backup-acp-outbound-test-20261218`）
- 另一个隔离 profile：`headless` 模板 → `C:\Users\Lenovo\.dsh\profiles\acp-outbound-headless`（备份 `C:\Users\Lenovo\.dsh\backup-acp-outbound-headless-20261218`）
- 安装包：本仓库 `dsh-acp-outbound-0.1.0.tgz`（24,450 B）
- 被驱动 agent：仓库内 `test/fixtures/mock-acp-agent.mjs`（真实子进程、真实 ACP v1 JSON-RPC stdio，非 mock 函数）
- 真实宿主启动：调用 `dsh-app-boot` 的 `runProfile`，不经过某个特定会话/预设的 LLM 路由

## 结果

1. `dsh plugin --profile <profile> add <tgz>` 两次均成功；profile 的 `package.json` 增加 `dsh-acp-outbound` 依赖，`dsh.profile.bundles` 增加 `dsh-acp-outbound`。`--dump-config` 中出现 `# == dsh-acp-outbound` 与 `- id: acp-outbound`。
2. 真实 DSH 工具注册表 `ctx.tools.getAll()` 中出现 `acp_run`、`acp_chat`、`acp_sessions`，且 `acp_sessions` 的 `action` 枚举为 `list/status/close/delete`。
3. 通过真实工具流水线 `ctx.tools.execute({ calls: [...] })` 调用：
   - `acp_sessions(status)`：`ok:true`，`defaultAgent:"mock"`，limits 为 `maxConcurrent:2`、`maxSessions:32`、`idleMs:600000`、`timeoutMs:300000`、`maxOutputBytes:32768`、`maxPromptBytes:65536`。
   - `acp_run(prompt:"hello from real DSH host")`：真实启动 mock agent 子进程，`ok:true`、`fresh:true`、`stopReason:"end_turn"`、`text:"echo(sess-27780-1): hello from real DSH host"`。
   - `acp_chat(name:"smoke", prompt:"first turn")`：`ok:true`、`fresh:true`、`sessionId:"sess-41508-1"`。
   - 第二次 `acp_chat(name:"smoke", prompt:"second turn")`：`ok:true`、`reused:true`、`sessionId` 不变、`text:"echo(sess-41508-1): second turn"`。
   - `acp_sessions(list)`：返回名为 `smoke` 的会话，`live:true`、`liveCount:1`。
4. 宿主关闭后端口 7699 不再监听；未发现残留 mock agent 子进程；测试状态文件 `sessions.json` 已删除。

## 注意事项与未覆盖项

- 插件配置读取路径是 `$DSH_HOME/acp-outbound.json` 或 `DSH_ACP_OUTBOUND_CONFIG`。把配置放进 profile 目录必须显式设置环境变量；本次验收使用 `DSH_ACP_OUTBOUND_CONFIG` 指向隔离 profile 内的文件。
- `headless` 模板在没有 task 时会自行退出并卸载工具注册表；本次完整往返改用 `web` 模板隔离 profile，宿主监听 `127.0.0.1:7699` 且保持活跃。
- 全程使用模拟 ACP agent，**不是**真实 Hermes 或真实模型。本机 Tailscale 处于 Running，但唯一对端是离线 Android 设备，没有在线 Hermes 主机；本机也没有 `hermes` 或 `paseo` 命令，`~/.ssh/config` 不存在。因此真实远端 Hermes + Tailscale SSH 端到端尚未验收。
- 本次工具调用是直接走真实工具注册表流水线，未经过某个 LLM 会话的 function-calling 决策；插件 schema 已通过 rc.4 `dsh-tools` 的 `assertSupportedJsonSchema` 与 `projectToolSchema` 离线校验。
- `desktop` profile 未被修改；插件未安装到桌面正式 profile。
