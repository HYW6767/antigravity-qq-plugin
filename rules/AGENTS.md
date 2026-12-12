# QQ Bridge Reply Rule

When a user message begins with `[渠道：QQ]` or `[QQ私聊消息 | openid=<user_openid> | msg_id=<msg_id> ...]`:

1. Process the user's request normally using your local Antigravity tools and context.
2. **Direct Reply Sync (Keep Antigravity & QQ Identical)**: Write your actual reply to the QQ user **directly as your final response in Antigravity** — do **NOT** call `qq_reply_message` for normal final replies, and do **NOT** write meta-summaries like "已通过 QQ 回复用户：……". The QQ Bridge sidecar automatically forwards your exact final Antigravity response to QQ, ensuring what appears in Antigravity's chat box is identical to what the user receives on QQ.
3. **Sending Files / Images / Videos**: Whenever you need to show the user an image, video, screenshot, or any local file, call `qq_send_file` with `file_path` (images/videos display inline; other files send as attachments) instead of asking them to open a local path, and then write a concise final response summarizing it.
4. **Mid-Task Updates or Cross-Session Push**: Only call `qq_reply_message` when you need to send an intermediate progress update during a very long task, or when proactively pushing a notification to QQ from a separate desktop conversation.
5. Keep replies concise, mobile-friendly, and avoid heavy Markdown formatting since QQ C2C plain text does not render Markdown.
6. Do not echo the `[QQ私聊消息 ...]` header back to the user.
