---
name: qq-bridge
description: Configure, inspect, install, and troubleshoot the QQ Bridge plugin that connects QQ Official Bot API (C2C private chat) to local Antigravity.
---

# QQ Bridge Management Skill

Use this skill when the user wants to configure QQ Official Bot credentials (`appId`, `clientSecret`), switch between `webhook` and `websocket` mode, update the `allowedOpenIds` whitelist, inspect sidecar health, or install the plugin into `~/.gemini/config/plugins/qq-bridge`.

## 1. Check Status

Call the `qq_get_status` MCP tool (or send `GET http://127.0.0.1:18766/ipc/status`) to inspect:
- `mode`: `"webhook"` or `"websocket"`
- `allowedOpenIdsCount`: number of whitelisted QQ users
- `antigravityConnected`: whether `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are available
- `sessions`: active `user_openid -> conversationId` mappings

## 2. Configure Credentials & Allowlist

Configuration lookup order:
1. `QQ_BRIDGE_CONFIG` environment variable (if set)
2. `~/.gemini/antigravity/sidecar_data/qq-bridge/config.json` (recommended — survives plugin updates)
3. `<plugin_dir>/config.json`

Required fields:
- `qq.appId`: QQ Bot AppID from QQ Open Platform (`q.qq.com`)
- `qq.clientSecret`: QQ Bot AppSecret (`clientSecret`)
- `qq.mode`: `"webhook"` (default, official recommended) or `"websocket"` (legacy WS bots)
- `security.allowedOpenIds`: Array of allowed QQ `user_openid` strings

Tip: If `allowedOpenIds` is empty, the owner can message `/whoami` to the QQ bot to get their `user_openid` and then add it to `config.json`.

## 3. Troubleshooting

- **Webhook validation (`op: 13`) fails**: Verify `qq.clientSecret` matches QQ Open Platform, the public HTTPS tunnel forwards to `http://127.0.0.1:18765/qq/webhook`, and reverse proxy does not alter the raw JSON body.
- **QQ API returns IP whitelist error**: Add this computer's public egress IP to the QQ Open Platform IP Whitelist.
- **Passive reply fails after 5 minutes**: QQ C2C passive reply `msg_id` expires after 5 minutes (max 5 replies per `msg_id`). For very long tasks, send an intermediate status update or view full output in Antigravity on the PC.
