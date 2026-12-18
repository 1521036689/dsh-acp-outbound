# 真实 Hermes 隧道联调阻塞记录（2026-12-18）

> 历史记录：本文记录的是当时的阻塞状态。远端脚本路径问题已解决，真实 Hermes 端到端已通过；现状以 `docs/REAL-HERMES-ACCEPTANCE-20261218.md` 为准。

## 已完成

- 按用户提供内容写入 `C:\Users\Lenovo\.dsh\acp-outbound.json`（此前无同名文件，无需备份覆盖）。
- 用插件自身的 `resolveInitialConfig` + `normalizeConfig` 校验：
  - `defaultAgent = hermes`
  - `command = ssh`
  - `args` 完整读到你给的 argv（`-T -p 2222 -i C:\Users\Lenovo\.ssh\hermes_acp -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new root@127.0.0.1`）
  - `cwd = /home/hatch`
  - `permission = allow`
  - `startupTimeoutMs = 60000`，agent `timeoutMs = 900000`
- `127.0.0.1:2222` TCP 可连，sshd 在线；用 `ssh -vvv` 验证：
  - 远端为 `OpenSSH_9.6p1 Ubuntu-3ubuntu13.20`
  - ED25519 key `hermes_acp` 被接受并认证成功
  - 远端日志明确显示 `/home/hatch/workspace/hermes-acp-tunnel/ssh/authorized_keys:1: key options: command user-rc`，即强制命令已生效

## 阻塞点

向该连接发送 ACP `initialize` 帧，或执行任何远端命令，均返回：

```
/home/hatch/workspace/hermes-acp-tunnel/run-hermes-acp.sh: line 7: /root/.local/bin/hermes: No such file or directory
exit 127
```

即远端强制命令脚本把 Hermes 可执行文件路径写死为 `/root/.local/bin/hermes`，但该路径在远端不存在。由于 `authorized_keys` 绑定了 `command` 选项，客户端无法用传入其它命令来绕过；必须从远端修正脚本或另配一个不带强制命令的 key/端口。

## 下一步（需远端修正）

在远端核对 Hermes 实际路径：

```bash
ls -l /home/hatch/.local/bin/hermes
```

然后把 `run-hermes-acp.sh` 第 7 行的 `/root/.local/bin/hermes` 改成实际绝对路径；若脚本依赖 `HOME`，注意强制命令以 `root` 登录但家目录可能是 `/root`，并不等于 `/home/hatch`。修正后本机能继续跑 ACP initialize 探针和端到端验收。

桌面正式 profile 仍未安装、未改动。
