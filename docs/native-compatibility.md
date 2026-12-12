# 原生宿主兼容机制与升级核验

本文说明原生目录挂载依赖的运行时契约、失败恢复与客户端升级核验方式。整体请求流和计量边界见 [architecture.md](architecture.md)，安全与信任边界见 [SECURITY.md](../SECURITY.md)。

## 设计原则

- 不改写客户端安装文件，如 `app.asar` 与 `bin/language_server.exe`。渲染层钩子、目录扩展和角色 keeper 在运行时安装、更新和卸载。
- 不硬编码打包压缩后的变量名，不向真实 Redux store 派发试探 action。
- 必需能力缺失或存在歧义时拒绝挂载（Fail-Closed），不继续执行该窗口的端点切换或目录提交。先前已挂载或其他窗口已完成更新时，仍需尝试恢复已有改动。
- 官方账号、订阅、权限和额度不是插件的修改目标；仅合并第三方模型目录与用户明确授权的 Orchestrator 角色。

## 运行时能力契约

[sidebar.mjs](../lib/sidebar.mjs) 从 CDP 枚举中先筛选 `127.0.0.1` 上的 HTTP / HTTPS 页面，再通过页面运行时版本标记与 Antigravity 原生侧栏 selector 确认主窗口。2.37–2.39 使用的 HTTPS 与 2.40.0 使用的 HTTP 都可识别；普通本地网页、Sidecar 页面和其他非回环页面不会仅因本地地址而作为宿主 renderer。每个已确认窗口在同一 CDP 连接内枚举顶层词法绑定并执行脚本。若顶层词法列表为空，[native-cdp.mjs](../lib/native-cdp.mjs) 从实际 React provider 的只读函数闭包枚举候选，并通过 Redux root reducer 表定位被打包器 tree-shake 的 slice reducer；随后 [native-renderer.mjs](../lib/native-renderer.mjs) 仍对服务、slice、action、缓存及角色 provider 做语义验证。扫描全局属性时跳过访问器，不主动触发这些 getter。

| 能力 | 识别依据 | 缺失或歧义时的行为 |
| --- | --- | --- |
| 原生服务核心与 RPC | 从界面锚点向上遍历 React Fiber Context Provider；要求唯一的 `authService._lsClient` 服务核心，并检查 `setCloudCodeURL`、`getCascadeModelConfigData`、`cloudCodeService.getAvailableModels` | 拒绝挂载；仅恢复传输时只要求服务核心与端点写入方法 |
| 状态容器与偏好接口 | Redux store 具备 `getState`、`dispatch`、`subscribe`；可选偏好 provider 的状态包含 `setPrefValue` | 目录操作要求唯一 store；传输恢复不要求 store，偏好接口不是基础定位的必需项 |
| `userStatus` 更新器 | slice 名称为 `userStatus`，有 `reducer` 函数，action 类型为 `userStatus/setUserStatus` | 挂载要求唯一匹配，不通过试探 dispatch 判断 |
| 模型目录缓存 | 模型加载函数包含 `getAvailableModels` 与 `fetchedAtMs`、`inFlight`、`result`、`response` 字段访问；沿单参访问函数或加载器内联的 `.get` / `.set` 定位 `WeakMap` | 兼容空缓存，非空时校验条目结构；缺失或多张匹配缓存时拒绝挂载，不按相似条目猜测 |
| Orchestrator 角色 provider | `stateProvider` 具备 `getState`、`setState`、`onDidChange`，且包含明确的 `orchestrator-model-roles` 字符串条目 | 未授权任何角色时可缺失；授权执行或规划角色时必须命中；多候选歧义拒绝挂载 |

缓存定位只检查可见函数源码与对象关系，不调用找到的加载器或访问函数。它能适应符号重命名和辅助函数内联，但不是通用 JavaScript 数据流分析器。

## 运行模式

| 模式 | 职责与边界 |
| --- | --- |
| `attach` | 完整扫描并强校验挂载前置契约；通过后才进入刷新与安装阶段 |
| `inspect` | 优先复核 `window.__agyNativeRendererHints` 中少量已验证名称；线索失效时重新完整扫描，以 `attachError` 表示可诊断的挂载阻塞 |
| `transport` | 从 React Context 定位原生端点接口，不依赖登录态、Redux slice、缓存或词法枚举，用于优先恢复官方连接 |
| `restore` | 官方端点归位后定位 store、reducer 和缓存，以重新读取官方目录并清理第三方扩展 |

完整定位与复核的开销取决于窗口和客户端构建。在已验证基线上，完整定位约一秒，线索复核约 1–2 毫秒；这些是观测值，不是性能保证。角色 provider 若首次扫描尚未加载，后续正式挂载会重新完整发现。

## 目录事务与异常恢复

### 刷新事务

[native-model-refresh.mjs](../lib/native-model-refresh.mjs) 按以下顺序执行：

1. 核验必要 RPC、store 方法和更新 action，再切换目录读取端点并使已定位的 UI 模型缓存失效。
2. 读取模型目录，检查格式与已导入模型是否齐全。
3. 异步读取完成后重新获取最新 `userStatus`，避免使用旧快照覆盖期间到来的官方账号或额度刷新。
4. 使用独立合并对象交给原生 reducer 预演，检查非目录业务字段引用、序列化指纹及模型 ID 顺序。正式 dispatch 另建 payload，避免复用被 reducer 写入 Symbol 标记或被 Immer 冻结的对象。
5. 提交后再次核对这些不变量，异常时尝试撤回目录提交并恢复官方端点；恢复不能确认时明确报错，不将其当作清理成功。

该流程不是跨窗口原子事务；原生 reducer 或 RPC 契约变化时仍可能需要人工排查。账号状态校验的实现范围以 [native-model-state.mjs](../lib/native-model-state.mjs) 和刷新函数为准。

### 恢复与回滚职责

[native-host.mjs](../lib/native-host.mjs) 区分两类失败：

- 未曾挂载且尚未改动的新窗口在定位预检失败时直接返回原始诊断，不启动冗余目录清理扫描。
- 存在先前挂载，或本轮已有其他窗口成功时，仍尝试回滚。先逐窗口恢复官方端点，再对已恢复窗口清理目录；一个窗口失败不阻止尝试其他窗口，最后汇总未完成项。

挂载函数负责自身失败后的恢复。管理协调层仅在目录挂载已完成、后续钩子等阶段失败时执行外层清理，避免重复恢复同一个失败。

### 后台巡检退避

后台通常每六秒巡检一次。若一次检查已发现挂载阻塞，不在同一轮再次发起相同的完整挂载扫描。连续失败后，自动重试等待依次为 15、30、60 秒，随后保持 60 秒上限；实际尝试时间还受巡检节拍影响。

冷却期间仍维护侧栏入口。手动同步、修改连接或模型配置会重置退避，成功挂载或暂停也会清除等待。正常未登录检查不会新增失败退避。

## 状态诊断与升级排查

运行 `node manage.mjs status`，或通过已鉴权的管理 API `/api/status` 查看状态。已挂载窗口的定位摘要位于 `native.pages[].compatibility`：

| 字段 | 含义 |
| --- | --- |
| `appVersion` | 客户端报告的版本 |
| `resolver` | 定位机制标识，目前为 `semantic-runtime-v1` |
| `discovery` | `full` 表示完整发现，`validated-hints` 表示线索复核 |
| `attachError` | 本次定位发现的基础挂载阻塞；`null` 表示这些前置检查通过，不等于后续 RPC 或工具往返已验证 |
| `userStatusSlice` | 发现的账号 slice 绑定名称 |
| `orchestratorProvider` | 角色 provider 名称；没有候选时可为 `null` |
| `modelCache` | 模型缓存绑定名称 |
| `modelLoader` | 模型加载函数名称 |
| `modelCacheAccessor` | 缓存访问函数名称，内联时可与 `modelLoader` 相同 |
| `lexicalBindings` | CDP 返回的顶层词法名称数量；为 0 时可从 provider 闭包只读发现，摘要同时包含 `bindingSource: closure` |

摘要记录最近一次成功挂载的定位结果，不应据此假定每次巡检都已刷新。首次挂载失败时可能没有 `pages` 摘要，应优先查看 `native.error`；特定角色授权还要求对应 provider 可用。

客户端升级后若拒绝挂载：

1. 确认宿主窗口已打开并完成登录，检查状态中的版本与错误。
2. 区分服务核心或 RPC 契约、Redux store / slice、缓存调用链、角色 provider 四类问题，不直接替换为另一组压缩名称。
3. CDP 的“接口不支持”表示方法不存在；“接口调用失败”附带首行协议原因，窗口刷新或执行上下文重建可能属于瞬态故障。
4. 保留原始错误，等待自动退避重试，或在窗口稳定后手动同步一次。若恢复未确认，先保留本地服务，不强行结束进程。
5. 更新适配后，依次执行离线回归、实机无生成审计和必要的真实上游工具验证。

## 验证分层与适用范围

| 验证方式 | 覆盖与影响 |
| --- | --- |
| `npm test` 或 `node --test test/*.test.mjs` | 使用隔离目录、合成响应与本机测试服务，不调用真实上游，不产生模型费用 |
| `node test/live-official-audit.mjs --live-readonly` | 读取官方状态，执行暂停、挂载、重复挂载、再次暂停，最后恢复原开关；比较账号、权限、额度余额与上限、实验及角色状态，不发起模型生成；若检测到额度余额或上限不一致将直接报错退出 |
| `node test/live-native-smoke.mjs --live-paid` | 使用已保存的第三方模型验证真实生成与宿主工具流程，可能产生渠道费用 |

实机审计会改变运行中的挂载状态，应在没有活跃生成或待审批工具轮次时执行。动态额度重置时间与倒计时描述需要与余额、上限分别判断。

实机基线：**Windows Antigravity 2.37.0、2.38.0、2.39.0 与 2.40.0**。2.40.0 改用本机 HTTP 主 renderer，1.4.4 原先只识别 HTTPS 页而将其漏掉；1.4.5 先以运行时版本和原生侧栏确认主窗口，再从 CDP 实机枚举确认模型 RPC、闭包 slice、缓存与角色 provider，并完成严格只读审计：20 项官方模型均启用，账户/权限/实验状态与额度余额及上限一致，挂载、重复挂载和恢复后仍停在官方端点。该轮官方生成与第三方请求均为 0。2.39.0 还验证了强制结束守护进程后的 renderer 自恢复与服务重启重挂；2.40.0 的这类故障注入未重复执行。未执行真实第三方生成与工具往返；不将已测版本的只读审计扩大为所有未来版本或所有上游模型已通过。离线合成回归不能替代真实模型生成与工具往返。

若未来客户端将绑定隐藏到模块闭包、改写缓存结构、替换 React provider 层次或变更 RPC / slice 契约，需要依据实际结构适配；语义定位不保证任意内部重构都能自动兼容。
