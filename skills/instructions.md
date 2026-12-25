Fastmail mail, contacts, calendar and memos of the user.

<!-- include: safety -->
- Reply only with `reply_to_email`, forward only with `forward_email`.
<!-- if: reply_draft reply_send -->
- Both save a draft by default. Pass `sendImmediately: true` only when the user asked to send now.
<!-- end -->
<!-- if: reply_send|send_email|send_copy -->
- Read the answer of each send, and report exactly that: sent, waiting for approval, declined or not known.
<!-- end -->

Before a task, read its skill with `resources/read`: `skill://NAME/SKILL.md`, where NAME is one of {{skills}}.
