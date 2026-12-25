**Get a clear yes for the recipients and the text, send one time, and report exactly what the answer says.** Some servers send at once, others wait for an approval.

| Answer says | Meaning | Tell the user |
|---|---|---|
| `sent successfully` | The mail is out | It was sent. |
| `Nothing will be sent until you approve it` | It waits as a draft, for 10 minutes | It is not sent yet. The user approves it on the review card, if the answer offers that, or at the link. Never approve it yourself. |
| `declined` or `expired` | Not sent, the draft is kept | It was not sent. Send again only when the user asks for it. |
| `being processed`, `uncertain`, a timeout or an unclear error | Not known. The mail can still go out | It is not known. Do not send again. |

- **Tell the user each `Warning` in the answer,** also when the mail was not sent. A part of the original is missing in the message, or can be wrong.
- If such a mail is in Sent, it was sent. If it is not there, that proves nothing.
- While a mail waits for approval, do not send a changed version. The user declines the first one before that.
