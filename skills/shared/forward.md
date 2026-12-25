- **For forwards, ALWAYS use {{forward}}.** Never rebuild a forward as a new email with a pasted "Forwarded message" header. That retypes the original, breaks its layout and drops the attachments.
- **Your text is only the note above the original.** The header, the original body and the attachments are added automatically.
<!-- if: reply_draft reply_send -->
- **A draft is the default.** {{send_now}} only when the user explicitly asked to send now, and confirm once more before you do.
<!-- end -->
<!-- if: reply_draft !reply_send -->
- **You can only save a forward as a draft.** The user reviews it and sends it in Fastmail.
<!-- end -->
<!-- if: !reply_draft reply_send -->
- **You cannot save a forward as a draft.** {{send_now}} on each call, and only after the user saw the recipients and said yes.
<!-- end -->
