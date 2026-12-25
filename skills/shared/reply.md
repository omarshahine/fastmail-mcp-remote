- **For replies, ALWAYS use {{reply}}.** It sets the recipient, the subject and the threading, and it quotes the original.
<!-- if: create_draft -->
- **Never use {{create_draft}} for a reply.** The result is an orphan email with no `In-Reply-To`/`References` headers and no quoted original, so the recipient sees a new email and not a reply.
<!-- end -->
<!-- if: reply_draft reply_send -->
- **A draft is the default.** {{send_now}} only when the user explicitly asked to send the reply now, and confirm once more before you do.
<!-- end -->
<!-- if: reply_draft !reply_send -->
- **You can only save a reply as a draft.** The user reviews it and sends it in Fastmail.
<!-- end -->
<!-- if: !reply_draft reply_send -->
- **You cannot save a reply as a draft.** {{send_now}} on each call, and only after the user saw the text and said yes.
<!-- end -->
- **Reply to all only when asked.** {{reply_all}} only when the user explicitly chose "reply all". The default is the sender only.
- **Do not paste the original into your text.** The quote is added automatically.
