# 安全机制与信任边界

本文描述当前实现提供的保护及其限制，不代表独立安全审计、沙箱或跨操作系统用户的完整隔离保证。运行机制见 [architecture.md](docs/architecture.md)，宿主兼容与恢复见 [native-compatibility.md](docs/native-compatibility.md)。

## 信任模型

插件以当前登录操作系统用户身份运行，通过本机回环服务与 Antigravity 本地 DevTools 接口协作。主要保护目标是：

- 分离官方 Cloud Code 通道与用户配置的第三方供应商通道。
- 加密保存供应商 API Key，限制本地管理接口的未授权访问。
- 不改写宿主安装文件，保持官方账号、订阅、额度和权限状态。
- 限制本地持久化数据，避免将会话正文或凭据写入用量账本。

同一系统用户下的进程共享账户权限边界，包括访问用户目录、DPAPI 当前用户密钥与 DevTools 活动端口。插件不声称防御已取得该用户执行权限的本地恶意程序，也不能以回环绑定替代操作系统隔离。

使用第三方模型时，适配后的提示词、附件及工具上下文需要发送到用户选定的供应商；供应商的数据保存与处理规则不受本插件控制。模型返回的工具调用仍由宿主执行并沿用宿主审批，插件不另行提供工具执行沙箱。

## 凭据存储与双通道鉴权

### 静态凭据

[store.mjs](lib/store.mjs) 使用 Windows DPAPI `ProtectedData` 的 `CurrentUser` 作用域加密 API Key，再存入独立数据目录中的连接配置。解密后的凭据会缓存在当前后台进程内存中，修改或删除连接时使缓存失效；这不是对内存读取攻击的防护。

配置经同目录临时文件和重命名原子替换写入，Node 写入模式为 `0o600`。在 Windows 上，该模式不等于插件单独配置了严格 NTFS ACL；实际文件访问权限依赖用户目录现有 ACL，凭据密文另受 DPAPI 当前用户绑定保护。

管理接口的 `publicState()` 移除保存的密文字段，仅用 `hasKey` 指示是否已有密钥。用户输入的明文 Key 用于保存，不通过状态读取接口回显；修改已保存服务商的源站地址时须重新输入 API Key。

### 请求头隔离

[protocols.mjs](lib/protocols.mjs) 为第三方生成请求重新构造鉴权头：

- Chat Completions 与 Responses 使用供应商的 `Authorization: Bearer`。
- Messages 使用供应商的 `x-api-key` 与 `anthropic-version`；非官方 Anthropic 域名的兼容网关同时附带该供应商 Key 的 Bearer 头。
- 不复制宿主 Google / Cloud Code 登录凭据、项目标识或客户端鉴权头到第三方请求。
- 官方通道保留宿主原有鉴权，剔除必要的逐跳传输头，不注入第三方 API Key。

`validateExtraParams()` 限制附加参数最多 24 个键，JSON 序列化字符串长度不超过 4096 个 JavaScript 字符。它拦截核心请求结构及 `authorization`、`api_key`、`apikey`、`x_api_key`、`access_token`、`project`、`user_agent`、`google_*` 等保留键；`extra_body` 内也检查鉴权保留键。额外参数不是任意请求头注入入口。

服务商与模型可选的 `User-Agent` 及自定义请求头经 `validateUserAgent()` 与 `validateCustomHeaders()` 校验：仅允许可见 ASCII 字符（拦截换行与控制字符注入），最多 16 个请求头，禁止覆盖 `Authorization`、`x-api-key`、`anthropic-version`、`Cookie`、`Host`、`Content-Length`、`Content-Type`、本地管理令牌及 `x-goog-*` / `x-google-*` / `x-codeium-*` / `x-antigravity-*` 前缀字段；且仅作用于第三方请求，不修改宿主官方通道请求头。

## 本地接口与前端保护

### 回环绑定与令牌

管理守护服务、Sidecar 代理和原生分流代理均绑定 `127.0.0.1`。守护服务与原生代理使用动态端口，Sidecar 使用宿主提供的端口，不向局域网网卡监听。

| 接口 | 已实现的访问约束 |
| --- | --- |
| 管理守护服务 | 校验 `Host` 必须匹配当前回环地址与监听端口；非静态资源请求校验每次启动生成的 256-bit 随机管理令牌，支持 `X-Bridge-Token` 或 `token` 查询参数；管理 JSON 请求体上限为 256 KiB |
| 宿主跨源调用 | 只对已挂载窗口源站集合返回 CORS 允许头，对非白名单 `OPTIONS` 预检返回拒绝；实际管理 API 仍要求令牌，CORS 本身不是身份认证 |
| Sidecar 代理 | 校验 `Host` 为当前回环地址、本插件 `plugin://` 宿主标识，或宿主网关转发所保留的明确回环地址（`localhost`、`127.0.0.1`、`[::1]`，端口必须有效，可与 Sidecar 监听端口不同）；仅开放静态管理资源的无令牌 `GET`，其余请求均要求有效的非空 `ANTIGRAVITY_SIDECAR_UI_TOKEN`（支持 `X-Sidecar-Token` 或 `token` 查询参数，转发前移除查询令牌）；POST JSON 请求体上限为 256 KiB，上游解码响应上限为 16 MiB |
| 原生分流代理 | 使用每次启动随机生成的 192-bit 路径前缀，拒绝错误前缀、路径中的 `..` 和非允许 API 路径；该前缀属于访问凭据，应避免泄露 |

静态管理资源不要求管理令牌；能打开页面不等于能读取连接或执行变更。无 `Origin` 的本地请求不受浏览器 CORS 限制，但仍需通过管理令牌校验。令牌与随机路径不能防御可读取当前用户文件或进程状态的本地程序。

### 转发目标与缓冲边界

[native-proxy.mjs](lib/native-proxy.mjs) 将官方转发目标限制为 `OFFICIAL_ORIGINS` 固定源站集合；为离线测试保留 `127.0.0.1` / `localhost` 目标。它不是任意公网地址的通用代理。

- 生成请求 `/v1internal:streamGenerateContent` 的原始请求体读取上限为 64 MiB。
- 成功的目录响应 `/v1internal:fetchAvailableModels` 缓冲上限为 16 MiB。
- `gzip`、`deflate`、`br` 解压输出上限为 64 MiB。
- 其他官方 RPC 直接流式透传，不进行整包缓冲，也不宣称具有统一的请求体体积上限。
- 第三方非流式解码响应与本地代理响应读取上限为 16 MiB（超限时主动取消读取流）。错误提取会过滤原始 HTML 错误页并截断展示详情，但不能保证任意供应商错误内容都不含敏感数据。

### 管理页面策略

管理守护服务直接提供的静态资源设置 `Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff` 与以下 CSP：

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'
```

这限制脚本、连接和资源来源，但仍允许内联样式，不应解读为绝对的 XSS 防护。宿主侧栏浮窗的 iframe 另设 `referrerPolicy="no-referrer"`。Sidecar 转发层与宿主外层页面的策略由各自响应及宿主环境决定，不将直接管理页的全部响应头保证扩大到所有嵌入方式。

## 上游地址与宿主状态

### 地址校验的范围

第三方地址必须为 HTTPS；仅明确的 `localhost`、`127.0.0.1`、`[::1]` 允许 HTTP，以支持本地网关。地址中不得包含用户名、密码、查询参数或片段。

此校验针对已保存地址，不进行 DNS 解析、内网 HTTPS 网段封锁或完整重定向链安全验证，因此不是完整的公网 / 内网网络隔离或 SSRF 防护。应仅配置可信供应商或用户自己管理的网关。

### 宿主状态守恒与失败处理

插件不改写宿主安装目录文件。第三方目录使用 `agy-native-*` 标识，Orchestrator 执行和规划角色只按用户显式授权扩展，保留原有官方目录和角色。

目录刷新在预检和正式提交后检查非目录业务字段的引用、序列化指纹与目录顺序，防止覆盖官方账号、套餐、额度及权限。该保护依赖当前原生 reducer 与状态结构，不是对未来任意宿主实现的保证。

已识别为第三方的模型请求失败时明确报错，不静默转发到官方模型或其他供应商。恢复官方端点与清理目录分阶段执行，无法确认清理时保留错误，不伪报成功。

## 工具签名与推理续接边界

| 路径 | 保存与隔离方式 | 限制 |
| --- | --- | --- |
| Anthropic Messages / OpenAI Responses | [ProtocolTurnStateStore](lib/protocol-state.mjs) 在内存中保存签名思考块、遮蔽块或 `reasoning.encrypted_content`；按 `[sessionId, alias, protocol, callId]` 键隔离，深拷贝读写，最多 512 项 | 不落盘，进程重启或条目淘汰后不能保证续接完整 |
| Chat Completions 工具签名缓存 | [SignatureStore](lib/signature-vault.mjs) 最多 5000 项，保存第三方 `thoughtSignature`，回传宿主时替换为占位标记；重放按调用 ID 或工具名与参数的 SHA-256 摘要还原 | 该持久化缓存没有会话、档位与协议的复合隔离键，不能宣称具有上面相同的跨会话隔离保证；已携带调用 ID 的查找不回退参数摘要 |

Chat 路径重放时以 `stripUnknown: true` 剥离无法识别的异构签名，混合执行切换也会清理外部 Cloud Code 签名。这些措施不把签名缓存变成密钥保险箱或强隔离的多租户存储。

## 本地数据与应急处置

运行数据位于 `plugin_data/agy-model-bridge/`，不写入插件源码目录：

| 数据文件 | 内容与分享注意事项 |
| --- | --- |
| `connections.json` | 服务商、模型设置和 DPAPI 加密凭据；即使 Key 已加密，也不应公开分享完整配置 |
| `runtime.json` | 当前守护服务端口与管理令牌；不要公开、截图泄露或提交到代码仓库 |
| `usage-ledger.json` | 白名单内的时间、服务商 / 模型标识、协议、状态、Token 与性能 / 估算指标；不保存提示词、回复正文、思考内容、请求头或自由文本错误 |
| `native-sessions.json` / `native-executor-sessions.json` | 与宿主一致的 64-bit FNV-1a 会话标识哈希到模型 ID 的路由映射，不保存会话正文或标题；该哈希用于匹配，不是密码学匿名化 |
| `native-signatures.json` | Chat 工具调用思考签名缓存；未经过 DPAPI 加密，应视为本机私有运行数据 |

需要暂停接入时运行 `node manage.mjs detach`；需要恢复官方连接并停止后台时运行 `node manage.mjs stop`。停止流程会先清理侧栏浮窗、请求逐窗口恢复，再关闭本地服务；恢复未确认时命令会报错，而不是强行结束服务。操作前应先结束活跃生成与待审批工具轮次。

若疑似凭据泄露，先在供应商侧撤销或轮换 Key，再更新本地连接。报告问题时只提供脱敏版本、错误首行与复现步骤，不附完整配置、运行令牌、会话正文或签名缓存。
