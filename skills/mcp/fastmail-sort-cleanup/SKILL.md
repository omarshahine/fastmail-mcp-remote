<!-- requires: move_email -->
---
name: fastmail-sort-cleanup
description: Sort and clean up mail in Fastmail. Use to mark as read or unread, flag or star, move to a folder, archive, delete, tidy the inbox or handle many emails at once[[get_email: , and to undo such a change]].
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
- Use email IDs only from a result or from the user.
- **A move or a deletion takes the email out of all its folders** and puts it into one. Mail cannot be moved into Sent.
- **Before you move or delete many emails, show the user** how many, [[get_email: from which folder, a few subjects ]]and the target. Wait for a yes, unless the user already named exactly these emails. Do not count on the server to ask: it does so only in some clients, from 25 emails.
- Work in groups of up to 100.[[advanced_search:  Then count the rest with a new search.]]

## Undo

<!-- if: get_email -->
- **Marks are set, not switched.** Pass only the emails whose mark really changes, and keep their IDs. In a compact list `*` is unread and `!` is flagged. To undo, set the opposite value only for these IDs.
- **Before a move or a deletion, look at the folders:** `get_email` with `format: "html"` shows them in `mailboxIds`. If the email is in one folder and not in Sent, a move back to it is a complete undo.
- **If it is in more than one folder, or in Sent, ask first.** Name the folders, and say that these tools cannot put it back completely.
- For many emails, check each one, or say before you start that the undo can be incomplete.
<!-- else -->
- This connection cannot see the old marks and folders of an email. Say before a change that you cannot promise an undo.
<!-- end -->
- These tools never delete for good. Trash can be emptied by Fastmail or the user, and then the mail is gone.

## Links for later

`generate_email_action_urls` makes one archive link and one delete link for each email. The links move the email out of all its folders too, and the archive link removes the flag. Each link works one time and for 24 hours. **Anybody with the link can use it,** without signing in, so make links only when the user asks. They work only with POST, so a click on a normal link does nothing.

## Examples

Archive one email:

```json
{"tool": "move_email", "arguments": {"emailId": "M101", "targetMailboxId": "P-archive"}}
```

Move two emails to Trash, after the user said yes:

```json
{"tool": "bulk_delete", "arguments": {"emailIds": ["M102", "M103"]}}
```

## Errors

| Answer contains | Do this |
|---|---|
| `Failed to move some emails`, `Failed to delete some emails`, `Failed to update some emails` or `failed:` | Some IDs failed, but the others are done. List the folder again before you repeat. |
| `Emails cannot be moved into Sent` | Nothing was moved. Tell the user. |
| `Cancelled` | The user said no. Nothing changed. |

## Not possible

- Make, rename or delete a folder, empty the Trash, or make a mail rule. The user does this in Fastmail.

## Safety

<!-- include: safety -->
