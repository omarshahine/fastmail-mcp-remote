<!-- requires: move_email -->
---
name: fastmail-sort-cleanup
description: Sort and clean up mail in Fastmail. Use to mark as read or unread, flag or star, move to a folder, archive, delete, tidy the inbox or handle many emails at once, and to undo such a change.
---

# Sort and clean up

## Which tool

| Action | One email | Many emails |
|---|---|---|
| Read or unread | `mark_email_read` with `read` | `bulk_mark_read` with `read` |
| Flag or unflag | `flag_email` with `flagged` | `bulk_flag` with `flagged` |
| Move or archive | `move_email` | `bulk_move` |
| Delete (to Trash) | `delete_email` | `bulk_delete` |

`read` and `flagged` are `true` by default. Pass `false` for the opposite.

## Rules

- **Folder IDs, not names.** Get them with `list_mailboxes`. To archive, move to the folder with the role `archive`.
- **Look first.** List the emails, and check the sender and subject of each one before you change it. Use IDs only from a result of this conversation, never made up.
- **Before you move or delete many emails, show the user** how many, from which folder, a few subjects and the target. Wait for a yes, unless the user already named exactly these emails.
- **There is no dry run.** From 25 emails, `bulk_move` and `bulk_delete` ask the user in some clients. Other clients do not ask, so do not count on it.
- **Work in groups of up to 100.** Then count the rest with a new search.
- **A move takes the email out of all its other folders.** An email with more than one label keeps only the target.
- Mail cannot be moved into Sent.

## Undo

- Read marks and flags: call the same tool with the opposite value.
- Move and delete: move the emails back to the old folder. So note the IDs and the old folder ID before you start. The ID of an email does not change when it moves.
- These tools never delete for good. Trash can be emptied by Fastmail or the user, and then the mail is gone.

## Links for later

`generate_email_action_urls` makes one archive link and one delete link for each email, for example for a digest page. Each link works one time and for 24 hours. **Anybody with the link can use it,** without signing in, so make links only when the user asks. A page must call them with POST. A click on a normal link does nothing.

## Examples

Archive one email:

```json
{"tool": "move_email", "arguments": {"emailId": "M101", "targetMailboxId": "P-archive"}}
```

Mark two emails as unread:

```json
{"tool": "bulk_mark_read", "arguments": {"emailIds": ["M101", "M102"], "read": false}}
```

Move two emails to Trash, after the user said yes:

```json
{"tool": "bulk_delete", "arguments": {"emailIds": ["M102", "M103"]}}
```

Undo that delete:

```json
{"tool": "bulk_move", "arguments": {"emailIds": ["M102", "M103"], "targetMailboxId": "P-inbox"}}
```

## Errors

| Answer contains | Do this |
|---|---|
| `Failed to move some emails`, `Failed to delete some emails` or `Failed to update some emails` | Some IDs failed, but the others are done. List the folder again before you repeat. |
| `failed:` after `bulk_flag` | The answer names the IDs that failed. The others are done. |
| `Emails cannot be moved into Sent` | Choose another folder. |
| `Cancelled` | The user said no. Nothing changed. Do not try again. |

## Not possible

- Make, rename or delete a folder, empty the Trash, or make a mail rule. The user does this in Fastmail.

## Safety

<!-- include: untrusted -->
