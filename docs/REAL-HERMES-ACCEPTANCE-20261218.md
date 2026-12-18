# 真实 Hermes ACP 端到端验收（2026-12-18）

> 历史范围：本文验证的是工具桥模式（0.1.x）。0.2.0 起主对话模式已实现，见 [`MAIN-CONVERSATION-ACCEPTANCE.md`](docs/MAIN-CONVERSATION-ACCEPTANCE.md)。文中"桌面未安装"为该次验收当时的状态，当前桌面已安装 0.2.0。

## 环境

- 配置：`<DSH_HOME>\acp-outbound.json`
- SSH：`<SSH_HOST>:<SSH_PORT>`，私钥 `<SSH_DIR>\<SSH_KEY>`，`BatchMode=yes`
- 远端：强制命令脚本 `/home/hatch/workspace/hermes-acp-tunnel/run-hermes-acp.sh`
- 远端 Hermes ACP：`agentInfo.name=hermes-agent`，`version=1.0.3`
- ACP 协议版本：1；`agentCapabilities.loadSession=true`，`promptCapabilities.image=true`
- DSH 宿主：隔离 `web` profile `acp-outbound-test`，`0.3.0-rc.4`，监听 `127.0.0.1:7701`

## 协议探针

通过强制命令向远端发送：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
```

stdout 得到合法 JSON-RPC 响应：

```json
{"jsonrpc":"2.0","id":1,"result":{"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true},"sessionCapabilities":{"fork":{},"list":{},"resume":{}}},"agentInfo":{"name":"hermes-agent","version":"1.0.3"},"authMethods":[...],"protocolVersion":1}}
```

启动日志全部在 stderr，stdout 只有协议帧，协议通道干净。

## 真实工具调用结果

通过真实 DSH 工具注册表 `ctx.tools.execute({ calls: [...] })` 调用：

1. `acp_sessions(status)`：`ok:true`；默认 agent `hermes`；`permission:"allow"`；`cwd:"/home/hatch"`；`timeoutMs:900000`；`startupTimeoutMs` 已在配置中设为 60000。
2. `acp_run(prompt:"用一句话说明你能做什么。请只回答一句话。")`：
   - `ok:true`，`fresh:true`，`stopReason:"end_turn"`
   - `text:"我是 Hermes，能帮你查资料、写代码、操作浏览器与终端、处理文件和邮件、做调研分析，并记住你的偏好以持续协助。"`
   - `elapsedMs:48583`
3. `acp_chat(name:"real-hermes", prompt:"记住数字 42，只回复“已记住”。")`：
   - `ok:true`，`fresh:true`，`text:"已记住"`，`elapsedMs:25881`
4. 第二次 `acp_chat(name:"real-hermes", prompt:"我刚才让你记住的数字是多少？只回复数字。")`：
   - `ok:true`，`reused:true`，同一个 `sessionId`
   - `text:"42"`，`elapsedMs:6188`
5. `acp_sessions(list)`：显示 `real-hermes` 会话，`live:true`，`cwd:"/home/hatch"`。

`REUSE_CHECK=true`。

## 清理

- 隔离宿主端口 7701 已关闭。
- 早期探针遗留的 4 个 SSH 进程已终止。
- 真实验收产生的 `<DSH_HOME>\acp-outbound\sessions.json` 已删除。
- 桌面正式 `desktop` profile 未安装、未改动、未重启。

## 结论

`dsh-acp-outbound` 已与真实 Hermes ACP 1.0.3 完成端到端验证：SSH 强制命令进入 ACP、initialize 正常、一次性任务与命名多轮会话均正常，热复用的第二个问题能记住第一轮上下文。

仍未覆盖：模型自主 function-calling 决策、桌面正式 profile 加载、长时间空闲回收/冷恢复 `session/load` 的真实 Hermes 行为。安装到桌面端前应先备份 `desktop` profile。
