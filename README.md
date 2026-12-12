<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
    <img alt="agy-model-bridge" src="assets/banner-dark.svg" width="100%">
  </picture>
</p>

<p align="center">
  <a href="#快速安装">快速安装</a> &nbsp;/&nbsp;
  <a href="#界面预览">界面预览</a> &nbsp;/&nbsp;
  <a href="#上游协议与模型管理">协议与管理</a> &nbsp;/&nbsp;
  <a href="docs/architecture.md">运行时架构</a> &nbsp;/&nbsp;
  <a href="docs/native-compatibility.md">宿主兼容指南</a> &nbsp;/&nbsp;
  <a href="SECURITY.md">安全与信任边界</a>
</p>

---

**agy-model-bridge** 将第三方模型直接挂载进 Antigravity 原生会话底部模型菜单及可选的 Orchestrator 执行、规划模型列表。文件读写、命令执行与工具审批继续使用宿主原生引擎，管理界面采用纯黑白极简设计，支持侧栏紧凑浮窗与辅助面板两种入口。

### 核心特性

- **原生目录与角色融合**：支持改名、上下调整菜单顺序，并可按模型独立授权加入 Orchestrator 执行或规划候选列表（默认均关闭）。
- **三种显式上游协议**：手动指定 `Chat Completions`、`Anthropic Messages` 或 `OpenAI Responses`，不按模型名或域名暗中切换；上游异常直接报错，绝不静默降级至其他模型。
- **双通道严格隔离**：官方会话保持直连且空闲自动归位；第三方请求重新构造鉴权头与可选自定义 `User-Agent` / 请求头，API Key 经本机 Windows DPAPI 加密保存。
- **90 天本地白名单账本**：按本地时区聚合 Token、缓存命中率、首个增量延迟（TTFT）、输出速率与等效费用估算，仅保存数字摘要，不落盘提示词、回复正文或思考内容。

---

## 界面预览

> 以下截图均来自本地隔离环境中的合成演示数据，不包含真实凭据或个人会话信息。

**模型管理与角色授权**

![模型管理界面预览](assets/preview-manage.png)

**本地用量与渠道效率统计**

![用量统计界面预览](assets/preview-usage.png)

---

## 快速安装

### 环境要求

- **Windows 10 / 11**（凭据加密依赖 Windows DPAPI，暂不支持 macOS / Linux）。
- **Node.js >= 22** 并加入 `PATH`；纯内置标准库实现，无需执行 `npm install`。
- **Antigravity**（已实机验证 `2.37.0`、`2.38.0`、`2.39.0` 与 `2.40.0` 的兼容定位及目录挂载；详细验证边界见[宿主兼容指南](docs/native-compatibility.md)）。

### 安装

```powershell
git clone https://github.com/zjyzip/agy-model-bridge.git
cd agy-model-bridge
.\install.ps1  # 也可直接运行：node .\manage.mjs setup
```

默认安装至 `%USERPROFILE%\.gemini\config\plugins\agy-model-bridge`。在 Antigravity 的 `Customizations -> Plugins` 中确认“第三方模型”已启用，即可点击左侧栏 **“模型连接”** 打开管理浮窗：

1. 保存服务商名称、API 地址与 API Key（遇网关盾拦截可在折叠栏配置第三方专用 `User-Agent` 或附加请求头）。
2. 点击“拉取模型”或左下角“手动添加 ID”，勾选目标模型后点击 **“导入并挂载”**。
3. 点击已挂载模型卡片，按需调整显示名称、上游协议、容量窗口、推理强度或 Orchestrator 角色开关。
4. 在原生会话底部菜单选择模型即可开始对话，完成后在“用量统计”查看趋势与明细。

### 更新、暂停与卸载

- **更新**：先结束活跃生成，在 `Customizations -> Plugins` 暂时关闭“第三方模型”（或退出客户端），在源码目录执行 `git pull --ff-only` 后重新运行 `.\install.ps1`（或 `node .\manage.mjs setup`），再重新启用插件；本地连接与统计自动保留。
- **仅暂停**：在管理浮窗点击“暂停接入”，或执行 `node manage.mjs detach`。
- **完整卸载**：先结束活跃会话并在 `Customizations -> Plugins` 关闭“第三方模型”（或退出客户端），再执行：

```powershell
& "$env:USERPROFILE\.gemini\config\plugins\agy-model-bridge\uninstall.ps1"
# Node 入口：node "$env:USERPROFILE\.gemini\config\plugins\agy-model-bridge\manage.mjs" uninstall
```

默认保留 `plugin_data/agy-model-bridge` 下的加密连接与统计；如需彻底清除，追加 `-PurgeData`（Node：`--purge-data`，清除不可撤销）。

---

## 上游协议与模型管理

### 三种上游协议

| 协议 | 上游路径 | 适配内容 |
| --- | --- | --- |
| OpenAI Chat Completions | `/v1/chat/completions` | 文本、函数工具调用、流式增量、推理字段与用量 |
| Anthropic Messages | `/v1/messages` | 函数工具与结果、图片/PDF、临时缓存断点、预算/自适应思考、签名块续接 |
| OpenAI Responses | `/v1/responses` | 平铺函数工具、结构化输出、推理摘要、`store: false` 加密推理续接 |

新导入模型默认使用 Chat Completions；需要 Messages 或 Responses 时请在模型弹窗中手动选择并保存。Messages 会自动在工具、系统指令与最近用户块设置最多三个临时缓存断点（实际命中取决于上游规则）；Responses 默认开启无状态加密推理续接。连接测试探针（对话、流式、工具调用）按当前保存协议发起真实合成请求，可能产生渠道费用。

### 容量、请求头与统计口径

- **容量窗口**：支持自由输入上下文与最大输出，提供 `32K / 64K / 128K / 200K / 400K / 1M` 常用快捷值；实际支持上限以服务商渠道声明为准，输出余量保护使用字节估算值。
- **自定义请求头**：支持在服务商或单模型高级设置中附加受校验的可见 ASCII 请求头（如 `User-Agent`、`anthropic-beta`、网关标识头），自动拦截覆盖鉴权与宿主内部保留头，且绝不触碰官方通道。
- **本地统计口径**：输入包含缓存读取，输出包含推理 Token，总 Token 不重复相加；上游未返回用量时不计为零消耗。费用按渠道公开倍率、按次价格或自定义单价做等效估算，不代表实际账单扣费。

---

## 本地数据、目录结构与核验

运行数据独立存放在 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-model-bridge\`，不写入源码目录：
`connections.json`（连接与 DPAPI 加密凭据）、`native-settings.json`（接入开关）、`native-sessions.json` / `native-executor-sessions.json`（会话哈希路由）、`native-slots.json`（目录槽位）、`native-signatures.json`（Chat 工具签名缓存）、`usage-ledger.json`（90 天用量账本）与 `runtime.json`（本地进程端口与令牌，请勿公开）。Messages 与 Responses 的推理续接项仅在隔离内存中最多保留 512 项，进程重启后自动清空。

<details>
<summary><strong>查看项目目录结构</strong></summary>

```text
agy-model-bridge/
├── plugin.json                    # 插件清单、版本与图标入口
├── package.json                   # 运行依赖约束与测试脚本
├── LICENSE                        # MIT 开源许可证
├── .gitignore                     # 本地数据与临时文件忽略规则
├── install.ps1                    # Windows PowerShell 安装与更新入口
├── uninstall.ps1                  # Windows PowerShell 停止与卸载入口
├── manage.mjs                     # setup/install/status/apply/detach/stop/uninstall
├── launch.mjs                     # 独立浏览器打开管理界面入口
├── SECURITY.md                    # 安全机制、隔离设计与信任边界
├── assets/
│   ├── logo.svg                   # 单色插件图标
│   ├── banner-dark.svg            # 深色主题架构头图
│   ├── banner-light.svg           # 浅色主题架构头图
│   ├── preview-manage.png         # 模型管理脱敏预览图
│   └── preview-usage.png          # 用量统计脱敏预览图
├── lib/
│   ├── store.mjs                  # 连接、档位、请求头校验与 DPAPI 凭据
│   ├── runtime.mjs                # 守护进程健康检查和版本协调
│   ├── process-lock.mjs           # 原子 PID/nonce 进程锁与损坏辅助文件隔离
│   ├── local-http.mjs             # 回环 Host 校验、令牌比对与有界响应读取
│   ├── installer.mjs              # 安装目录校验、安全停止与卸载
│   ├── provider.mjs               # 模型发现、能力元数据与合成探针
│   ├── provider-fetch.mjs         # 无重定向流式传输与调用方超时控制
│   ├── schema-adapter.mjs         # Schema 规范化、附件与工具历史转换
│   ├── sse-transport.mjs          # SSE 切帧、连接重试与错误提取
│   ├── signature-vault.mjs        # 工具调用思考签名的暂存与重放
│   ├── protocols.mjs              # 协议选择、端点/请求头合并与用量归一化
│   ├── protocol-state.mjs         # 有界内存中的协议续接状态
│   ├── protocol-anthropic.mjs     # Messages 请求和响应适配
│   ├── protocol-responses.mjs     # Responses 请求和响应适配
│   ├── usage-stats.mjs            # 本地账本、时段聚合与费用估算
│   ├── gateway.mjs                # Chat 请求整形与本地网关
│   ├── native-protocol.mjs        # 宿主目录与流式生成协调
│   ├── native-proxy.mjs           # 原生通道请求转发与第三方分流
│   ├── native-sessions.mjs        # 会话和混合执行路由映射
│   ├── native-host.mjs            # 宿主目录挂载与状态检查
│   ├── native-cdp.mjs             # CDP 传输与只读闭包作用域定位
│   ├── native-renderer.mjs        # 运行时 slice、缓存和角色 provider 定位
│   ├── native-model-refresh.mjs   # 独立预检、临时切换端点与归位
│   ├── native-model-state.mjs     # 模型目录、顺序与角色同步
│   ├── native-request-hooks.mjs   # 发送、审批、分支继承钩子
│   └── sidebar.mjs                # 侧栏入口、CDP 绑定注入和浮窗生命周期
├── sidecars/manager/
│   ├── main.mjs                   # 托管代理、后台服务和管理 API
│   └── sidecar.json               # 托管启动配置
├── ui/
│   ├── index.html                 # 黑白主题、沙箱弹窗与统计布局
│   └── app.js                     # 页面交互、主题同步与非密钥草稿暂存
├── skills/model-connections/
│   └── SKILL.md                   # 智能体功能与操作说明
├── docs/
│   ├── architecture.md            # 架构、计量口径和边界
│   └── native-compatibility.md    # 原生宿主兼容机制与升级核验
└── test/                          # 隔离单元、集成和 UI 契约测试
```

</details>

### 维护与验证

```powershell
node manage.mjs status
node manage.mjs apply
node manage.mjs detach
node --test test/*.test.mjs
```

自动化测试在隔离临时目录内使用合成响应运行，不调用真实付费上游。`node test/live-official-audit.mjs --live-readonly` 用于实机无生成对照审计并自动恢复原启用状态；`node test/live-native-smoke.mjs --live-paid` 会调用已保存第三方模型验证原生工具往返（可能产生渠道费用）。详细机制见 [docs/architecture.md](docs/architecture.md)、[docs/native-compatibility.md](docs/native-compatibility.md) 与 [SECURITY.md](SECURITY.md)。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
