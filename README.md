<p align="center">
  <img src="./assets/logo.png" alt="QQ Bridge Logo" width="160" />
</p>

<h1 align="center">Antigravity QQ Bridge (<code>qq-bridge</code>)</h1>

一个面向 **Google Antigravity** 的原生插件，让你可以通过 **QQ 官方机器人接口（C2C 私聊）** 在手机 QQ 上远程使用自己电脑上的 Antigravity。

> [!IMPORTANT]
> **项目声明**
> 1. **致谢与灵感**：本项目参考了 [dsh-qq-plugin](https://github.com/xcisxc29/dsh-qq-plugin) 的交互与功能设计——因为作者觉得非常好用，于是想在 Antigravity 上也做一个类似体验的插件。
> 2. **实验性项目**：本项目是作者尝试 **vibe coding** 打造的实验品，部分边界场景和功能可能尚不完善，使用前请注意评估与备份。
> 3. **维护说明**：作者目前是学生，时间与精力有限，**可能不会持续维护**；如遇问题欢迎提 Issue、PR 或直接 Fork 自行魔改。

## ⚠️ 已知平台接口限制（本插件不提供无效的伪选项）

> [!WARNING]
> **安装前请先阅读**：本插件严格只调用 Antigravity 与 QQ 开放平台的**官方公开接口**，**绝不提供无法真正生效的“伪开关 / 伪选项”**，也不会通过逆向内部接口或模拟点击绕过安全机制。以下能力受平台接口本身限制，目前无法由插件直接接管：

| 限制项 | 原因与现状 | 推荐替代做法 |
| :--- | :--- | :--- |
| **自动切换「极速」权限预设 & 接管平台强制弹窗** | Antigravity 公开建会话接口不支持直接指定「极速」审批模式，也没有提供远程点掉已弹出原生 UI 弹窗的 API；显式 deny 规则与 MCP 首次授权弹窗仍由平台强制控制。 | 可在「行为设置 → QQ 远程审批（实验性）」开启官方 `PreToolUse` 钩子，在默认会询问的工具执行**前**发到 QQ 回复 `同意` / `拒绝` / `电脑确认`（返回 `auto_approve` / `deny` / `ask`，默认关闭且超时自动拒绝）；如需完整手机端操作体验，也可开启 Antigravity 官方 `Remote Control`。 |
| **独立推理等级参数 & 实时校验账号可用模型** | `CreateConversation` 与 `agentapi send-message` 没有独立的推理等级参数，也没有公开的 `ListModels` RPC。 | 直接通过 `/model` 传入带强度后缀的模型（支持周期表代号如 `氢`、`氖高`、`碳`、`氦`，其中 Helium 官方 ID 为 `gemini-helium-*`，未指定强度默认补全 `-medium`）；若你的账号未开放某模型，Antigravity 服务端会自动回退至默认可用模型。 |
| **远程中断任务（`/cancel`）** | `ConversationService` 公开文档未提供取消运行中对话的 RPC。 | 暂不提供 `/cancel` 指令。 |
| **超过 200 MB 的单文件发送** | QQ 官方机器人 OpenAPI v2 单文件硬上限为 **200 MB**（直传上限 5 MB，本插件已对 5~200 MB 自动切换官方分片上传）。 | 超过 200 MB 的文件受腾讯服务端硬限制无法直发，需分卷压缩或通过网盘/中转链接发送。 |
| **Obsidian Prism 主窗口 CDP 特效透传** | Antigravity 的 MCP App 控制台运行在严格隔离的沙箱 `iframe` 内。 | 控制台已自动同步 `obsidian-prism` 的调色板、强调色、圆角、字体与动效参数；但主窗口 WebGL 动态壁纸、鼠标波纹、桌宠、遥测条等 CDP 叠层无法跨帧穿透到控制台内部。 |

---

## 核心功能

### 1. 原生 Antigravity 插件与可视化控制台（MCP App）
- 由 **Sidecar（后台桥接服务）+ MCP Server / MCP App（可视化控制台与工具）+ Rules + Skill** 组成，安装即用，支持从 Antigravity **左侧边栏** 或 **右侧辅助面板 `+` 菜单** 打开 **QQ Bridge 控制台**（原生深浅色自适应，并自动适配 [obsidian-prism](https://github.com/RMvdesi/obsidian-prism) 插件的调色板、强调色、圆角、字体与动效设置；受 MCP App 沙箱 iframe 隔离限制，主窗口 WebGL 壁纸/鼠标波纹/桌宠等 CDP 叠层不会跨帧穿透到控制台内部）。
- **QQ 开放平台官方扫码授权连接**：在控制台点击生成二维码，手机 QQ 扫码直接跳转 QQ 开放平台授权/创建机器人；授权后通过 **AES-256-GCM 端到端加密** 自动回传并解密 `AppID` 与 `AppSecret` 写入本地配置（密钥不经过大模型），自动以 **WebSocket 网关** 上线，无需公网域名或内网穿透。
- **支持手动填写 AppID 连接与双模式切换**：除 WebSocket 网关外，也完整支持 QQ 官方 **Webhook 模式**（内置 Ed25519 密钥派生、`op: 13` 回调验证与 `op: 0` 请求验签）。

### 2. 安全控制与一键认主白名单
- **严格 C2C 私聊 + OpenID 白名单**：只响应私聊消息，默认拦截所有非白名单用户。
- **2 分钟一键认主 & 扫码配对**：在控制台「白名单与会话」点一下按钮开启 2 分钟认主窗口，在手机 QQ 给机器人随便发一句话即可自动将你的 `user_openid` 加入白名单并立刻关闭窗口；也支持 `/pair <配对码>` 与 `/whoami` 方式绑定。

### 3. QQ 内可用指令
直接在手机 QQ 私聊机器人即可使用：

```text
/new [标题]         新建对话（默认落在固定项目），未填标题则按聊天内容自动生成
/list               列出当前工作区的 QQ 会话（行尾附 6 位短 ID）
/list all           列出全部项目会话夹，回复编号或名字即可进入
/switch <编号>      按编号切换对话（引用历史列表消息再回编号，编号永不过期）
/switch <id>        按行尾 6 位 ID 跨项目切换对话，例如 /switch e716f0
/model <名字>       查看或切换模型（支持编号、模糊关键词、周期表代号如 氢/氖高/碳/氦，Helium 映射为 gemini-helium-*，未指定强度默认中，或完整模型 ID）
/current            显示当前绑定对话、项目、模型与运行状态
/help               显示指令帮助
```

### 4. 热生效行为设置与诊断
- **行为设置（保存后立即热生效，无需重启）**：
  - **允许其他会话推送到 QQ**（默认开启）：允许电脑上正在运行的任意 Antigravity 会话主动向 QQ 推送消息或文件。
  - **附件合并窗口（毫秒）** & **等不到文字就自动处理附件**：先发图再打字自动合并提交。
  - **单条回复字数上限**：超过上限自动转为 `.md` 文件发送，不截断（填 `0` 不限制）。
  - **大文件分片上传**：发送本地文件 `<= 5 MB` 走快速直传，`> 5 MB` 自动切换 QQ 官方 OpenAPI v2 分片上传（`upload_prepare` → COS 分片 `PUT` → `upload_part_finish` → `files`，最高支持 QQ 官方单文件上限 **200 MB**；超大图/视频若被富媒体软限制拦截会自动降级为普通文件附件发送）。
  - **回复聚合静默窗口（毫秒）**：短时间连续回复自动合并成一条。
  - **渠道上下文说明**：可自定义每次随消息交给 Agent 的手机端交互提示词，支持一键恢复默认。
  - **会话文件夹路径**：支持 **Windows 原生弹窗选择**、**面板内目录浏览**、**常用目录快捷标签**（默认 `~/.gemini/antigravity/qq-workspace`），并会自动注册为 Antigravity 左侧项目栏可见项目。
- **通道诊断、独立「版本与更新」页**：结构化记录每一次收发、热更新与失败日志，支持按类型筛选与一键清空；提供独立的「版本与更新」标签页查看版本与运行环境信息、一键检查 GitHub 最新版本并阅读 [CHANGELOG.md](./CHANGELOG.md)。

### 5. QQ 远程审批（`PreToolUse` 钩子，实验性，默认关闭）
- **在工具执行前发到 QQ 确认**：通过插件级 `hooks.json` 与 `scripts/pre-tool-approval.mjs` 实现，在控制台「行为设置 → QQ 远程审批」中开启即可（首次升级/安装后需重载一次 `qq-bridge` 插件或重启 Antigravity 以加载 `hooks.json`）。
- **默认安全策略（Fail-closed）**：
  - 默认**关闭**总开关，且默认开启**仅拦截当前 QQ 绑定的对话**（不影响电脑端日常工作）。
  - 支持按工具勾选拦截范围（默认仅 `run_command`，可选 `write_file` / `edit_file` / `search_web` / `invoke_subagent` / `call_mcp_tool`），插件自身的 QQ 回复/发文件/状态工具始终自动放行以防死锁。
  - 等待超时（15–280 秒，默认 120 秒）或本机 Sidecar 离线/异常时，钩子始终以退出码 `0` 返回 `deny`（也可改为 `ask` 回退电脑端弹窗），避免 Antigravity 钩子默认的 fail-open 意外放行。
- **手机端回复指令**（仅在存在待审批请求时生效，不会误拦普通聊天里的 `ok` / `1`）：
  - **同意执行**：`同意` / `允许` / `批准` / `y` / `yes` / `ok` / `1`（多条待审批时可带 4 位编号，如 `同意 A3F9`）
  - **拒绝执行**：`拒绝` / `不同意` / `取消` / `n` / `no` / `0`（如 `拒绝 A3F9`）
  - **转电脑弹窗**：`电脑确认` / `转电脑` / `ask`
- **边界提醒**：`auto_approve` 仅接管默认会弹出询问的工具调用，仍尊重显式 `deny` 规则，也不会接管 MCP 首次授权等平台强制弹窗；开启后 QQ 白名单等同于本机执行审批入口，请严格保持仅限本人 `allowedOpenIds`。如需完整的手机端远程查看与操作体验，也可在电脑端 `Settings > System > Environments > Remote Control` 开启 Antigravity 官方 `Remote Control`。

---

## 环境要求

- **Google Antigravity**（桌面端）
- **Node.js >= 20**（运行时零第三方依赖；仅重新构建 UI 时需 `npm install`）
- Windows（已内置 PowerShell 安装脚本与原生文件夹选择弹窗；核心桥接代码同样兼容 macOS / Linux）

---

## 快速安装与使用

### 1. 克隆仓库并安装到 Antigravity

```powershell
git clone https://github.com/HYW6767/antigravity-qq-plugin.git
cd antigravity-qq-plugin

# 如需修改 ui/ 源码后再构建（仓库已附带或可重新构建 dist/console.html）：
# npm install
# npm run build:ui

# 一键安装到 ~/.gemini/config/plugins/qq-bridge（不会覆盖已有 config.json）
powershell -ExecutionPolicy Bypass -File .\scripts\install-plugin.ps1
```

安装完成后，Antigravity 会自动发现并加载 `qq-bridge` 插件，无需重启。

### 2. 在控制台中扫码连接机器人

1. 在 Antigravity **左侧边栏** 或 **右侧辅助面板 `+` 菜单** 中打开 **QQ Bridge** 控制台。
2. 在「连接 → 扫码连接」中点击 **「生成 QQ 开放平台授权二维码」**，用手机 QQ 扫码跳转 QQ 开放平台选择或创建机器人并确认授权。
3. 授权完成后，机器人会自动以 WebSocket 模式上线，控制台顶部显示 **「QQ 已在线」**。
4. 切换到 **「白名单与会话」**，点击 **「开启 2 分钟一键认主」**，然后在手机 QQ 给机器人随便发一句话（如“你好”）完成本人绑定，即可开始使用。

> 如需使用 **Webhook 模式** 或已有 `AppID` / `AppSecret`，可在控制台切到 **「手动填 AppID 连接」** 填写配置，并通过 Cloudflare Tunnel 等工具将本机 `http://127.0.0.1:18765/qq/webhook` 暴露为公网 HTTPS 回调地址。

---

## 项目结构

```text
qq-plugin/
├── plugin.json                     # Antigravity 插件清单
├── assets/sidebar-icon.svg         # 左侧栏与插件列表极简图标
├── assets/logo.png                 # 版本页与 README Logo
├── CHANGELOG.md                    # 版本更新日志
├── hooks.json                      # PreToolUse 远程审批钩子（默认关闭，需在控制台开启）
├── mcp_config.json                 # MCP Server 配置 (qq-bridge-mcp)
├── config.example.json             # 配置文件模板（切勿提交含密钥的 config.json）
├── sidecars/qq-bridge/sidecar.json # Antigravity 托管的后台 Sidecar 定义
├── rules/AGENTS.md                 # 引导 Agent 回复消息与发送本地文件到 QQ
├── skills/qq-bridge/SKILL.md       # 配置与排障 Skill
├── scripts/
│   ├── build-ui.mjs                # 使用 esbuild 将 ui/ 打包为单文件 dist/console.html
│   ├── pre-tool-approval.mjs       # PreToolUse 远程审批钩子脚本（fail-closed）
│   └── install-plugin.ps1          # 一键安装/覆盖升级脚本（保留已有 config.json）
├── src/
│   ├── sidecar-entry.mjs           # Sidecar 入口与热重载传输管理
│   ├── mcp-server.mjs              # MCP Server + MCP App 资源与私有工具
│   ├── bridge-core.mjs             # 消息路由、指令集、权限锁定、附件合并与回复聚合
│   ├── antigravity-client.mjs      # ConversationService / agentapi 与 transcript 兜底
│   ├── qq-api.mjs                  # QQ 官方 OpenAPI v2（文本与富媒体/文件发送）
│   ├── qq-qr-bind.mjs              # QQ 开放平台扫码绑定与 AES-256-GCM 本地解密
│   ├── ws-client.mjs               # QQ 官方 WebSocket Gateway 客户端
│   ├── webhook-server.mjs          # QQ Webhook 服务（Ed25519 验签）与本地 IPC
│   ├── crypto-ed25519.mjs          # Ed25519 密钥派生与签名验签
│   ├── folder-picker.mjs           # 原生文件夹选择器与面板目录浏览
│   ├── model-matcher.mjs           # /model 中英文、周期表代号与大小写模糊匹配
│   ├── obsidian-prism-compat.mjs   # obsidian-prism 插件配置探测与主题令牌兼容
│   ├── state-store.mjs             # 会话映射、列表快照与认主配对持久化
│   ├── update-checker.mjs          # GitHub 版本检查与本地更新日志读取
│   └── config.mjs                  # 配置加载、默认值与原子保存
├── ui/                             # MCP App 控制台前端源码
├── dist/console.html               # 打包后的单文件自包含控制台页面
└── test/                           # Node 内置测试套件
```

---

## 开发与测试

```powershell
# 安装前端打包依赖（@modelcontextprotocol/ext-apps、esbuild、qrcode-generator）
npm install

# 修改 ui/ 后重新构建单文件控制台
npm run build:ui

# 运行全部单元与集成测试
npm test
```

---

## 合规与安全提示

- **仅限个人自用**：本插件通过 Antigravity 官方插件 / Sidecar / MCP 接口在本地运行，不提取或转发 Google OAuth 凭证。请**仅将自己的 QQ OpenID 加入白名单**，切勿共享给多人、开放群聊公用或转作外部模型代理，以免违反 Google Antigravity 服务条款。
- **权限风险**：如果你在 Antigravity 桌面端为 QQ 工作区开启了自动审批，发往 QQ 的消息可能会直接驱动本机命令执行，请务必开启白名单并妥善保管你的 `config.json`（已加入 `.gitignore`，Push 前请再次确认未被跟踪）。
