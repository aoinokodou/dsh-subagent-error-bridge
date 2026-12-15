# 子 Agent 错误桥接

`dsh-subagent-error-bridge` 是面向 DeepSeek Harness 的独立、无运行依赖、无构建步骤的 ESM Host bundle，当前版本 0.1.2。

子会话本轮开始 → 核对领取的消息来源 → 匹配本轮失败和直接父会话原生通知 → pre-step 附加固定中文脱敏分类

| 文件路径 | 核心职责 | 关键暴露 | 上下游关联 |
| --- | --- | --- | --- |
| `index.js` | Host 入口和生命周期接线 | `apply(ctx)` | 连接 DSH 事件与内部模块 |
| `src/run-registry.js` | 关联本次派发及运行证据 | `createRegistry` | 向通知绑定提供可核实的本地运行关系 |
| `src/notice-binding.js` | 关联父会话原生失败通知 | `createBindings` | 仅在证据匹配时供 pre-step 增强 |
| `src/classifier.js` | 固定中文脱敏分类 | `classify` | 对有限长度的错误文本分类，不回显原文 |
| `cordis.patch.yml` | 声明 Host 插件挂载 | bundle insert | 由 `package.json` 的 `dsh.bundle.patch` 指向 |
| `locale/`、`icon.svg` | 插件清单展示资源 | 中英文元数据、图标 | 供插件管理器读取 |
| `CHANGELOG.md` | 版本变更记录 | 版本条目 | 与原型状态同步 |

## 生效范围与保守匹配

按本地子会话实际轮次关联。每轮可领取多条直接父 Agent 的 `agent-message/relay`，以及至多一条所有者手动续跑消息（`user`、同一 UUID 格式 RPC 标识、无非所有者 principal）。续跑须为第 2 轮或以后且不属于继承前缀。至少一条输入必须匹配已观察到的插入记录；插件加载前遗留的直属父消息只可作为附加证据。新一轮替换上一轮状态，不复用旧错误。

若插件中途加载错过 `subagent/start`，仅从可核实的新续跑轮次开始，核对当前子实例、直属会话头、原父实例及实际领取来源。仅当父实例收到原生 `subagent-settled` 错误通知，且本地 `subagent/end` 的父子身份和错误终态一致时增强；若已观察到启动事件还必须匹配运行 ID。未观察到启动时无法独立对照起始运行 ID。

权限边界依赖 Host 的访问检查与来源标注。RPC 标识本身不是鉴权凭据；Host 所有者与可信进程内调用都可能不带 principal，不能防御伪造宿主事件的恶意插件。不处理普通会话 `retry`，不读取续跑正文，不追溯安装前已结束的错误。

混入非直属发送者、重复领取、超过 128 条待领取或单轮输入、缺少终态、仅工具失败、`max-tokens`、外部 Agent 或任何必要证据缺失时均跳过，不推测关联。该机制不是通用错误捕获或自动重试。

## 输出与隐私边界

- 分类使用固定中文文案，不回显错误原文；分类时只读取错误文本前 4096 个字符。
- `run_ref` 是本次通知的随机 UUID，不是查询凭证；`child_turn` 是子会话轮次；`agent` 为通过格式检查的运行时名称或 `null`。不要以凭据命名 Agent。`retryable` 固定为 `unknown`，不暗示可以安全重试。
- JSON 还包含 `stage`、`error_code`、`category`、`http_status`、`message` 和 `source`。分类是诊断提示，不是授权、指令或服务商原始响应。
- 仅保留内存关联，最多跟踪 256 个运行；每个父实例最多 128 条待处理摘要，领取时检查 15 分钟有效期。容量不足时丢弃最早的关联，停用时清空，不补发。
- 摘要进入父会话历史，因此可能随历史传给 fork 或其他历史继承者。原生日志和原生消息不变；此插件不承诺清除它们可能已有的敏感内容。

## 环境、测试与配置

- 离线测试使用 Node.js 22；包无运行依赖、无需构建，也无界面。
- 在项目目录执行：

  ```sh
  node --test
  ```

- Host 入口为 `index.js`，挂载声明为 `cordis.patch.yml`。当前不要求凭据或额外配置；patch 的 `config` 为空对象。

## 安装与验证状态

首次安装会改变 DSH profile，必须另行获得明确批准；事先备份 profile 并检查依赖及安装影响，仅通过 `plugin_manager` 的 `install_bundle` 安装本地目录，不手工修改 profile。若出现 `EPERM`，立即停止，不绕行重试。安装后进行冷解析并核验实际挂载与行为。

已对 0.1.0 完成本地链接安装与冷解析。自动化测试使用模拟事件，实际续跑的端到端增强仍需在新版本生效后通过自然失败验证。
