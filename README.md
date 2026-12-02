# agy-model-bridge

将第三方模型接入 Antigravity 原生会话模型菜单与可选的 Orchestrator 执行、规划模型列表。文件读写、命令执行和工具审批继续使用宿主引擎。管理界面采用黑白主题，支持紧凑浮窗、点击外部收起及保留当前编辑状态。

## 功能

### 三种上游协议

| 协议 | 上游路径 | 适配内容 |
| --- | --- | --- |
| OpenAI Chat Completions | `/v1/chat/completions` | 文本、工具调用、流式增量、推理与用量 |
| Anthropic Messages | `/v1/messages` | 工具调用与结果、图片/PDF、缓存断点、签名思考块、原生用量 |
| OpenAI Responses | `/v1/responses` | 平铺函数工具、结构化输出、推理摘要、加密推理状态、原生用量 |

上游协议由用户在模型弹窗中手动选择：Chat Completions、Anthropic Messages 或 OpenAI Responses。新导入模型默认使用 Chat Completions，不会根据域名、模型名或渠道元数据自动切换；需要 Messages 或 Responses 时请显式选择并保存。不支持的附件、响应或流式异常结束会明确报错，当前主要承接宿主函数工具。

Messages 支持按型号采用预算思考或自适应思考，并在工具、系统指令和最近用户块设置临时缓存断点。缓存是否命中取决于上游支持、前缀与长度要求，插件不保证命中。Responses 默认使用 `store: false`，在工具循环中保留可用的加密推理项。

### 模型管理

- 显示名称与上游模型 ID 分离，改名不改变请求目标。
- 在“已挂载”页通过上移、下移调整顺序，同步至原生模型目录。
- 每个模型独立授权加入 Orchestrator 执行或规划候选列表，默认均关闭。
- 上下文与输出容量支持自由输入，并提供 32K、64K、128K、200K、400K、1M 常用快捷档位；实际可用窗口以服务商渠道声明为准。
- 容量标签区分渠道声明、预设和自定义来源；输出余量保护采用字节估算值，不能替代上游分词器。
- 调用次数、时段趋势与最近请求明细集中在“用量统计”页查看。

### 本地用量统计

“用量统计”提供今日、近 7 天、近 30 天和全部保留记录的时段趋势，支持服务商筛选、模型档位排行及最近请求明细。

- 仅统计经过本插件的第三方生成请求，不包含官方模型调用。
- 输入包含缓存读取，输出包含上游报告的推理 Token；总量不重复相加。
- 上游未返回用量时显示缺失覆盖情况，不将未知计为已测得的零消耗。
- TTFT 指请求开始到首个有效文本、思考或工具增量的等待时间；生成速率按上游输出 Token 与生成时间计算，缓冲返回时仅为近似值。
- 费用依据渠道公开倍率、按次价格或可选自定义输入/输出单价估算；未设费率显示未知。缓存折扣、渠道分组倍率、阶梯价及实际扣费可能不同，估算不是实际账单。
- 数据在本地保留最多 90 天，最近摘要保留 120 条；明细最多展示当前范围的 80 条。可清空全部或指定服务商的统计，不影响连接配置。
- 用量账本只允许保存模型标识、状态、数值与耗时，不存储提示词、回复正文、密钥或思考正文。

## 环境要求与安装

### 环境要求

- Windows 10 / 11（凭据加密依赖 Windows DPAPI，暂不支持 macOS / Linux）。
- Node.js >= 22 并加入 PATH；无需 `npm install`，克隆仓库需 Git。
- Antigravity（已验证 2.37.0，后续版本见[兼容指南](docs/native-compatibility.md)）。

### 安装

```powershell
git clone https://github.com/zjyzip/agy-model-bridge.git
cd agy-model-bridge
.\install.ps1  # 也可运行：node .\manage.mjs setup
```

默认安装至 `%USERPROFILE%\.gemini\config\plugins\agy-model-bridge`。在 Antigravity 的 `Customizations -> Plugins` 中确认“第三方模型”已启用，即可打开左侧“模型连接”。

### 更新

先结束活跃生成，在 `Customizations -> Plugins` 暂时关闭“第三方模型”（或退出客户端），在源码目录执行 `git pull --ff-only` 后重新运行 `.\install.ps1`（或 `node .\manage.mjs setup`），再重新启用插件。本地连接与统计自动保留。

### 暂停与卸载

- **仅暂停**：在管理浮窗点击“暂停”，或在插件目录运行 `node manage.mjs detach`。
- **卸载**：先结束活跃会话，在 `Customizations -> Plugins` 关闭“第三方模型”（或退出客户端），再运行：

```powershell
& "$env:USERPROFILE\.gemini\config\plugins\agy-model-bridge\uninstall.ps1"
# Node 入口：node "$env:USERPROFILE\.gemini\config\plugins\agy-model-bridge\manage.mjs" uninstall
```

默认保留 `plugin_data/agy-model-bridge` 下的连接与统计；如需一并清除，追加 `-PurgeData`（Node：`--purge-data`）。**数据清除不可撤销。**

## 使用

1. 打开左侧“模型连接”，保存服务商名称、API 地址与 API Key。
2. 拉取模型或手动添加 ID，勾选后“导入并挂载”。
3. 点击已挂载模型，配置显示名称、协议、容量、推理及可选 Orchestrator 角色，保存并同步。
4. 在“已挂载”页上移、下移调整模型菜单顺序。
5. 在原生会话底部菜单选择模型，完成请求后打开“用量统计”查看摘要。

连接测试按照已保存档位的协议运行，包括对话、流式与两轮工具回传。测试会向所选上游发送合成提示，可能产生服务商费用。

## 项目结构

```text
agy-model-bridge/
├── plugin.json                    # 插件清单、版本与图标入口
├── package.json                   # 运行依赖约束与测试命令
├── LICENSE                        # MIT 开源许可证
├── .gitignore                     # 本地数据与临时文件忽略规则
├── install.ps1                    # Windows PowerShell 安装与更新入口
├── uninstall.ps1                  # Windows PowerShell 停止与卸载入口
├── manage.mjs                     # setup/install/status/apply/detach/stop/uninstall
├── launch.mjs                     # 管理界面打开入口
├── SECURITY.md                    # 安全机制、隔离设计与信任边界
├── assets/logo.svg                # 单色插件图标
├── lib/
│   ├── store.mjs                  # 连接、档位、凭据与输入校验
│   ├── runtime.mjs                # 守护进程健康检查和版本协调
│   ├── installer.mjs              # 安装目录校验、安全停止与卸载
│   ├── provider.mjs               # 模型发现、能力元数据与合成探针
│   ├── schema-adapter.mjs         # Schema 规范化、附件与工具历史转换
│   ├── sse-transport.mjs          # SSE 切帧、连接重试与错误提取
│   ├── signature-vault.mjs        # 工具调用思考签名的暂存与重放
│   ├── protocols.mjs              # 协议选择、端点/请求头、用量归一化
│   ├── protocol-state.mjs         # 有界内存中的协议续接状态
│   ├── protocol-anthropic.mjs     # Messages 请求和响应适配
│   ├── protocol-responses.mjs     # Responses 请求和响应适配
│   ├── usage-stats.mjs            # 本地账本、时段聚合与费用估算
│   ├── gateway.mjs                # Chat 请求整形与本地网关
│   ├── native-protocol.mjs        # 宿主目录与流式生成协调
│   ├── native-proxy.mjs           # 原生通道请求转发与第三方分流
│   ├── native-sessions.mjs        # 会话和混合执行路由映射
│   ├── native-host.mjs            # 宿主目录挂载与状态检查
│   ├── native-renderer.mjs        # 运行时 slice、缓存和角色 provider 定位
│   ├── native-model-refresh.mjs   # 临时切换端点与归位
│   ├── native-model-state.mjs     # 模型目录、顺序与角色同步
│   ├── native-request-hooks.mjs   # 发送、审批、分支继承钩子
│   └── sidebar.mjs                # 侧栏入口和浮窗生命周期
├── sidecars/manager/
│   ├── main.mjs                   # 托管代理、后台服务和管理 API
│   └── sidecar.json               # 托管启动配置
├── ui/
│   ├── index.html                 # 黑白主题、模型管理和统计布局
│   └── app.js                     # 页面交互与非密钥草稿暂存
├── skills/model-connections/
│   └── SKILL.md                   # 智能体功能与操作说明
├── docs/
│   ├── architecture.md            # 架构、计量口径和边界
│   └── native-compatibility.md    # 原生宿主兼容机制与升级核验
└── test/                          # 隔离单元、集成和 UI 契约测试
```

## 本地数据与续接限制

运行数据存放在独立的 `plugin_data/agy-model-bridge/`，不写入源码目录：

- `connections.json`：连接、模型档位与加密凭据。
- `native-settings.json`：原生接入偏好。
- `native-sessions.json`、`native-executor-sessions.json`：会话哈希到模型的路由映射。
- `native-slots.json`：原生目录编号分配。
- `native-signatures.json`：Chat Completions 工具调用思考签名缓存。
- `usage-ledger.json`：用量聚合与有限请求摘要。
- `runtime.json`：本地进程端口与鉴权令牌，不应公开。

Messages 签名思考块与 Responses 加密推理项另外保留在按会话、档位、协议和调用 ID 隔离的内存中，最多 512 项，不写入用量账本。守护进程重启或状态淘汰会清空这些续接项；不能保证跨重启仍完整保留上游推理状态，必要时应开启新一轮对话。

## 维护与验证

在插件根目录执行：

```text
node manage.mjs status
node manage.mjs apply
node manage.mjs detach
node --test test/*.test.mjs
```

自动化测试使用隔离目录和合成响应，不调用真实付费上游。支持三种协议的成功、失败、流式截断、两轮工具调用、状态隔离、档位与排序、用量聚合和隐私字段校验。模型渠道真实兼容性仍需通过所选服务商实测。

当前版本已在 Antigravity 2.37.0 验证目录挂载、重复同步、暂停清理和已授权的 Orchestrator 角色同步。定位按运行时对象语义及模型缓存调用关系执行，不写死压缩变量名，也不向 Redux 提交试探动作。未来版本改变结构时仍可能需要适配；定位缺失或歧义会明确失败，恢复官方端点的步骤不依赖模型 slice 定位。

`node test/live-official-audit.mjs` 会实际读取官方账号、目录、实验和额度状态，并临时切换挂载状态，结束后恢复原开关；不发起模型生成。`node test/live-native-smoke.mjs` 会调用保存的第三方模型验证原生工具流程，可能计费。原生宿主兼容机制、诊断与升级核验见 [docs/native-compatibility.md](docs/native-compatibility.md)；凭据保护、请求隔离、本地数据及已知安全边界见 [SECURITY.md](SECURITY.md)。


## 开源协议

本项目采用 [MIT License](LICENSE)。分发源码或实质部分时须保留许可证与版权声明。`package.json` 保留 `private: true` 仅用于防止误发布到 npm，不限制遵循 MIT 协议使用本项目。
