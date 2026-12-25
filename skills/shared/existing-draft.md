**No tool sends an existing draft.** The user can send it in Fastmail, and that keeps it exactly as it is.
<!-- if: get_email send_email|reply_send -->

To send it from here, read the draft, make the same mail again and send that. If a file or a recipient cannot go with it, leave the sending to the user.

<!-- if: send_email -->
- **New mail:** {{send_email}}.
<!-- end -->
<!-- if: reply_send -->
- **Reply draft** (it has an `inReplyTo`): {{reply}} on the original email. {{send_now}}. A new email loses the conversation and the quote.
- **Forward draft:** {{forward}} on the original email. {{send_now}}.
<!-- end -->
- When the answer says that it was sent, offer to delete the old draft, so that it does not go out two times.
<!-- end -->
