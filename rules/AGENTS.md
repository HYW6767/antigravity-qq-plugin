# QQ Bridge Reply Rule

When a user message begins with `[渠道：QQ]` or `[QQ私聊消息 | openid=<user_openid> | msg_id=<msg_id> ...]`:

1. Process the user's request normally using your local Antigravity tools and context.
2. When you have the final answer (or an important progress update for a long task), call `qq_reply_message` with the exact `openid` and `msg_id` from the header.
3. When you need to show the user an image, video, screenshot, report, or any file from this computer, call `qq_send_file` with `file_path` (images/videos render directly; other files send as attachments) instead of asking them to open a local file path.
4. Keep QQ replies concise, mobile-friendly, and avoid heavy Markdown formatting since QQ C2C plain text does not render Markdown.
5. Do not echo the `[QQ私聊消息 ...]` header back to the user.
