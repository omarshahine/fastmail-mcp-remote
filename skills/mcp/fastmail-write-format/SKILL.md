<!-- requires: create_draft|update_draft|send_email -->
---
name: fastmail-write-format
<!-- if: create_draft send_email -->
description: Write, format, draft, edit or send a new email in Fastmail, with Markdown, HTML or plain text, sender address, cc and bcc. Use for each new email, for formatting questions (bold, lists, tables, links), and to change an existing draft.
<!-- end -->
<!-- if: create_draft !send_email -->
description: Write, format or edit an email draft in Fastmail, with Markdown, HTML or plain text, sender address, cc and bcc. Use for each new email, for formatting questions (bold, lists, tables, links), and to change an existing draft. This connection saves drafts and cannot send.
<!-- end -->
<!-- if: !create_draft -->
description: Write, format and send a new email in Fastmail, with Markdown, HTML or plain text, sender address, cc and bcc. Use for each new email and for formatting questions (bold, lists, tables, links). This connection cannot save drafts.
<!-- end -->
---

# Write and format mail

For an answer to an email or a forward, use the skill `fastmail-reply-forward`.

## Which tool

- `create_draft` saves a new email in Drafts. Use it unless the user asked to send.
- `send_email` is for a new email that the user asked to send now.
- `update_draft` changes the text of a draft, and can add files.

## Which body field

| Field | Use it for |
|---|---|
| `markdownBody` | Almost all formatted mail. It is converted to HTML. |
| `textBody` | The plain text version. |
| `htmlBody` | Only for a layout that Markdown cannot make. It is used as it is, without cleaning. |

<!-- if: create_draft|send_email -->
- Give at least one. Without one the answer is `Either textBody, htmlBody, or markdownBody is required`.
- **Give `markdownBody` and `textBody` together, with the same message.** The server does not make the plain text version for you.
- If you give `markdownBody` and `htmlBody`, the HTML is ignored.
<!-- end -->
- In `update_draft` and `reply_to_email` the plain text field is `body`, and it is required.
- In `forward_email` all body fields are optional. The plain text version comes from `body`, or else from the note that you gave.

## Markdown

Headings, bold, italic, strikethrough, lists, links, tables, quotes, code and lines work. One line break in the text is one line break in the email, and an empty line starts a new paragraph. Footnotes, highlights, emoji codes and math do not work. The full list with the HTML result: [references/markdown.md](references/markdown.md).

Keep an email simple: short paragraphs, few headings, a table only for real data.

## Addresses

- `to`, `cc` and `bcc` are lists of bare addresses: `["sam@example.com"]`. Do not write `Sam <sam@example.com>`.
- Never guess an address. Look it up with `search_contacts`, in an earlier email, or ask the user.
- `from` must be an address from `list_identities`. Without it the primary address is used.
- **No signature is added.** If the user wants one, write it at the end of each body field. `list_identities` in JSON can show the stored signature.
- Leave out `inReplyTo` and `references`. They are for special cases and do not make a proper reply.

## Edit a draft

<!-- if: update_draft -->
<!-- include: edit-draft -->
- **Formatting is not kept.** Pass `markdownBody` again if the draft had formatting. With `body` alone the draft becomes plain text.
- To change one sentence, read the draft with `get_email`, change your part, and pass all of it. `get_email` with `format: "html"` shows the exact HTML, and `htmlBody` takes it back with only your change. Leave out the quote that `get_email` shows below it.
- **`update_draft` cannot change** the recipients, the subject or the sender, and it cannot remove a file. Make a new draft with the correct data, and offer to delete the old one.
<!-- end -->

## Sending

<!-- if: send_email -->
<!-- include: approval -->
- No tool sends an existing draft. The user sends it in Fastmail, or you call `send_email` with the full content and offer to delete the old draft.
<!-- else -->
- This connection cannot send. Save a draft, and tell the user to review and send it in Fastmail.
<!-- end -->

## Examples

A formatted draft with a plain text version:

```json
{"tool": "create_draft", "arguments": {"to": ["sam@example.com"], "cc": ["kim@example.com"], "subject": "Notes from Monday", "markdownBody": "Hi Sam,\n\nThe result in short:\n\n| Topic | Owner |\n|---|---|\n| Budget | Kim |\n| Venue | Sam |\n\nThe [plan](https://example.com/plan) has the details.\n\nBest,\nAlex", "textBody": "Hi Sam,\n\nThe result in short:\n- Budget: Kim\n- Venue: Sam\n\nThe plan has the details: https://example.com/plan\n\nBest,\nAlex"}}
```

Send a short email now, from another address of the user:

```json
{"tool": "send_email", "arguments": {"to": ["sam@example.com"], "subject": "Running late", "textBody": "I will be there at 10:15.", "from": "alex.work@example.com"}}
```

Change the text of a draft and keep its formatting:

```json
{"tool": "update_draft", "arguments": {"draftId": "D201", "body": "Hi Sam,\n\nWednesday is better for me.\n\nAlex", "markdownBody": "Hi Sam,\n\n**Wednesday** is better for me.\n\nAlex"}}
```

## Errors

| Answer contains | Do this |
|---|---|
| `From address is not verified` | Use an address from `list_identities`. |
<!-- if: send_email approval -->
| `declined` | The approval was refused, by the user or by a client that cannot show the page. Nothing was sent, and the draft is kept. Say so, and ask before you try again. |
<!-- end -->
| `is not a draft` | Only a message in Drafts can be edited. |
| `Draft with ID` or `not found` | The draft was edited, sent or deleted. Look in `get_recent_emails` with `mailboxName: "drafts"`. |
| `You now have two drafts` | The new draft is good. Offer to delete the old one that the answer names. |
| `needs the write access level` or `needs the send access level` | The connection lacks that right. Do not try again. The user must connect again to change it. |

## Safety

<!-- include: untrusted -->
