# 更新日志 (Changelog)

## v1.1.0 (2026-12-14)

### 新增功能
- **检查更新与更新日志**：控制台「诊断」页新增「版本与更新」卡片，支持一键从 GitHub 检查最新版本（优先读取 Release，未发布 Release 时回退对比 `main` 分支 `plugin.json`）并查看本地/远程更新日志。
- **大文件分片上传（5 MB ~ 200 MB）**：发送本地文件超过 5 MB 时自动切换 QQ 官方 OpenAPI v2 分片上传协议（`upload_prepare` → COS 分片 `PUT` → `upload_part_finish` → `files`），支持秒传与超大图/视频自动降级普通文件附件。
- **`/model` 模糊匹配**：支持前缀缩写（`fl` / `pr` / `flite`）、分隔符变体（`flash-lite`）、中文关键词（`极速` / `轻量` / `推理`）与轻微拼写容错，并防止乱码误切。

### 界面与体验优化
- **Antigravity 原生界面统一 & Obsidian Prism 适配**：重制控制台样式，新增对 `obsidian-prism` 调色板、强调色、圆角、字体与动效设置的自动只读探测同步。
- **两端消息对齐与可读性提升**：精确镜像 Antigravity `PLANNER_RESPONSE` 回复原文到 QQ，并将桌面端会话中的用户请求文本置于渠道提示之前。

### 精简与修复
- **移除无效伪选项**：清理无法通过公开接口生效的权限预设、独立推理等级与 `/cancel` 选项，并在文档中如实说明平台限制。
- **工作区项目注册修复**：修复新建 QQ 对话项目未正常出现在 Antigravity 左侧栏的问题。

---

## v1.0.0 (2026-12-12)

### 初始版本
- 实现 QQ 官方机器人 C2C 私聊桥接（Webhook Ed25519 验签 + WebSocket 网关）。
- 提供 Antigravity MCP App 可视化控制台：QQ 开放平台扫码授权（AES-256-GCM）、2 分钟一键认主白名单、热生效行为设置、工作区目录选择与通道诊断。
- 支持 `/new`、`/list`、`/list all`、`/switch`、`/model`、`/current`、`/help` 等指令，以及回复原文精准镜像与跨会话主动推送。
