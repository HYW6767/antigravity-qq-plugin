---
trigger: always_on
---

# Push 前必须更新 CHANGELOG.md

在本仓库执行任何 `git push` 之前，必须先完成以下步骤：

1. 将本次推送包含的新增功能、界面优化或问题修复补充到 [CHANGELOG.md](../../CHANGELOG.md) 顶部对应版本（或最新更新小节）中，然后再提交并推送。
2. 若同时升级了 `plugin.json` / `package.json` 版本号，推送后同步创建或更新对应的 GitHub Release（`gh release create` / `gh release edit`），使 GitHub Releases 与控制台「检查更新」展示一致的更新日志。
