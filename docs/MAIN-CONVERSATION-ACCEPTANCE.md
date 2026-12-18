# 主对话模式验收（B 方案，2026-12-18）

## 目标

把 Hermes 从"工具桥被调用"升级为"DSH 主对话模型"：在 DSH 里像选择普通模型一样选 Hermes，看到流式思考、工具卡和文本。

## 实现

- `main.js`：host entry，注册 `acp-<agentId>` LLM provider。
- `src/main/adapter.js`：基于 DSH `LlmAdapter` 的适配器，按 DSH session 复用 ACP 子进程与会话。
- `src/main/turn.js`：ACP `session/update` → DSH `StreamChunk` 实时映射（文本、思考、工具调用、权限请求、finish）。
- `cordis.patch.yml`：新增 `acp-main-adapter`、`preset-hermes-acp`，保留原三个工具。

## 验证

`npm run check` 通过；`npm test` 33/33 通过（含消息转换、流式块映射、adapter provider/model、无用户提示词拒绝）。

隔离 `web` profile（0.2.0）真实 DSH 宿主：

- `llm.listProviders()` 包含 `acp-mock`。
- `llm.listModels('acp-mock')` 返回 `default` 模型。
- `llm.stream()` 输出 chunk 序列：`block-start, reasoning-delta, block-start, tool-call-delta, block-start, text-delta, text-delta, block-end×3, finish(stop)`。
- 最终文本来自真实 ACP 往返：`echo(sess-...): hello main conversation`。

## 桌面

- 桌面 `desktop` profile 已升级到 0.2.0，备份 `<DSH_HOME>\backup\desktop-pre-acp-outbound-020-20261218`。
- 已重启桌面应用加载 0.2.0。
- 尚需在桌面 GUI 中选择 `Hermes ACP` 预设做人工端到端体验验收。

## 边界

- provider 目前只声明文本输入；不转换 DSH 图片块。
- 工具调用呈现为 DSH tool-call 块；权限请求作为 reasoning 文本呈现，并按 agent 配置自动允许/拒绝。
- 主对话 provider 与工具桥并存，互不影响。

## 0.2.1 复验：桌面环境回归

桌面宿主不保证向插件注入 `DSH_INSTALL_DIR`。在隔离的真实 DSH `0.3.0-rc.4` 宿主中删除该变量与全局基类后，`0.2.0` 的入口未激活并报 `adapter.providerRetryPolicy is not a function`，与桌面模型选择器缺少 Hermes 的现象一致。

`0.2.1` 补全独立回退类的 DSH 默认契约后，在相同环境下复验通过：

- `llm.listProviders()` 返回 `acp-mock`。
- `llm.listModels('acp-mock')` 返回 `default`。
- `llm.stream()` 产出完整块序列，最终文本来自真实 ACP 往返，finish 为 `stop`。
- `npm test`：34/34 通过。

桌面使用仍要分别选择预设与模型；详见 [`RELEASE-0.2.1.md`](RELEASE-0.2.1.md)。
