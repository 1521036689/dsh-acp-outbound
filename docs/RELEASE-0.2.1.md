# 0.2.1：修复主对话 provider 注册失败

## 现象

DSH 中可以选到 `Hermes ACP` 预设与 `acp_run` / `acp_chat` / `acp_sessions` 工具，但模型选择器里没有 Hermes 提供方。

## 根因

`main.js` 只有在 `globalThis.DSH_LLM_ADAPTER` 或 `DSH_INSTALL_DIR` 可用时才能继承 DSH 提供的 `LlmAdapter` 基类；这是供宿主内工具子进程使用的环境，桌面宿主进程本身不保证注入。回退类 `DefaultLlmAdapter` 缺少 `providerRetryPolicy`、`imageRequestPricing`、`imageRequestTarget`、`prepareCall` 等基类默认方法，宿主执行 `registerAdapter()` 时抛出：

```text
TypeError: adapter.providerRetryPolicy is not a function
```

该异常被宿主记录为入口未激活，其余工具不受影响。此前的隔离验收脚本显式设置了 `DSH_INSTALL_DIR`，因此没有覆盖到桌面宿主的回退路径。

## 修复

补全 `DefaultLlmAdapter`，使其不依赖宿主安装目录、全局变量或运行时私有导入，也满足 DSH `0.3.0-rc.4` 的 `LlmAdapter` 默认契约。若宿主提供基类，仍保留继承路径。

## 验证

- `npm run check` 通过。
- `npm test`：34/34 通过；新增回归覆盖独立回退的默认能力、`prepareCall()` 与流式往返。
- 在隔离的真实 DSH `0.3.0-rc.4` 宿主中删除 `DSH_INSTALL_DIR` 与全局基类注入后，修复前入口报上述异常且 provider 列表为空；修复后 `llm.listProviders()` 列出 `acp-mock`，`llm.listModels('acp-mock')` 返回 `default`，`llm.stream()` 产出完整的文本、思考、工具与 finish 块。
- 同一无注入环境加载真实 Hermes 配置时，`llm.listProviders()` 返回 `acp-hermes`（显示名 `hermes`），模型目录返回 `default`（显示名 `hermes`）；`llm.stream()` 通过 SSH 隧道收到 60 个流式块（思考、文本、块结束与 finish），最终文本为“主对话 ACP 连接正常。”，停止原因为 `stop`。
- 发布包：`dsh-acp-outbound-0.2.1.tgz`。桌面 `desktop` profile 已安装，重启 DSH 后生效。

## 使用提醒

新建对话后需分别选择：Agent 预设 `Hermes ACP`，以及提供方 `hermes` / 模型 `hermes`（内部路由 `acp-hermes` / `default`）。适配器不公布推理档位，因此没有 Effort 选项。
