<!-- requires: get_memo|create_memo -->
---
name: fastmail-memos
<!-- if: create_memo -->
description: Private notes (memos) on an email in Fastmail. Use when the user wants to add, read, change or remove a note on an email that only they can see, for example a reminder or a payment date.
<!-- else -->
description: Read the private note (memo) on an email in Fastmail. Use when the user asks for their own note on an email. This connection cannot add or remove notes.
<!-- end -->
---

# Memos

A memo is a private note on one email. Fastmail shows it in yellow in the conversation. The other people never see it.

## Rules

- Pass the `emailId` of the email that has the note, not the memo ID.
- `get_memo` reads the note. `No memo found for this email.` is a normal answer.
- `create_memo` adds a note in plain text. Markdown stays as signs.
- **`create_memo` does not replace an old note.** It adds a second one, and `get_memo` shows only one. So read first.
- **`delete_memo` deletes for good.** It does not go to Trash. Show the text to the user first.
- To change a note: `get_memo`, then `delete_memo`, then `create_memo` with the full new text.
- A memo is not a message. To write to somebody, use a reply.
- A memo gives no alert at a certain time. If the user wants one, say so.

## Examples

Add a note:

```json
{"tool": "create_memo", "arguments": {"emailId": "M102", "text": "Paid on March 4 by bank transfer."}}
```

Read a note:

```json
{"tool": "get_memo", "arguments": {"emailId": "M103"}}
```

Remove a note:

```json
{"tool": "delete_memo", "arguments": {"emailId": "M103"}}
```

## Errors

| Answer contains | Do this |
|---|---|
| `Memos mailbox not found` | Memos are not turned on for this account. Tell the user. |
<!-- if: create_memo -->
| `has no messageId` | This email cannot have a memo. |
<!-- end -->

## Safety

<!-- include: untrusted -->
