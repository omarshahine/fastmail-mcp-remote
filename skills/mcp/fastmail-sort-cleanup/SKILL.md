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
<!-- if: get_email -->
- **Look first.** List the emails, and check the sender and subject of each one before you change it.
<!-- end -->
- Use IDs only from a result or from the user, never made up.
<!-- if: get_email -->
- **Marks are set, not switched.** So pass only the emails whose mark really changes. In a compact list `*` is unread and `!` is flagged. Keep these IDs for an undo.
<!-- else -->
- **Marks are set, not switched.** This connection cannot see the old marks, so do not promise an undo.
<!-- end -->
- **Before you move or delete many emails, show the user** how many, [[get_email: from which folder, a few subjects ]]and the target. Wait for a yes, unless the user already named exactly these emails.
- **There is no dry run.** From 25 emails, `bulk_move` and `bulk_delete` ask the user in some clients. Other clients do not ask, so do not count on it.
- **Work in groups of up to 100.**[[advanced_search:  Then count the rest with a new search.]]
- **A move or a deletion takes the email out of all its folders** and puts it into one. See Undo before you do it.
- Mail cannot be moved into Sent.

## Undo

<!-- if: get_email -->
- **Read marks and flags:** call the same tool with the opposite value, only for the emails that you really changed.
<!-- end -->
- **Move and delete:** move the email back to its old folder. This is complete only if it was in one folder, and that folder is not Sent.
<!-- if: get_email -->
- **So check before you move or delete:** `get_email` with `format: "html"` shows all folders in `mailboxIds`. Note them with the email ID, which does not change.
- **If the email is in more than one folder, or in Sent, ask first.** Say that these tools cannot put it back completely, and name the folders.
- For many emails, check each one, or say before you start that the undo can be incomplete.
<!-- else -->
- This connection cannot see the folders of an email. Say before a move or a deletion that you cannot promise an undo.
<!-- end -->
- These tools never delete for good. Trash can be emptied by Fastmail or the user, and then the mail is gone.

## Links for later

`generate_email_action_urls` makes one archive link and one delete link for each email, for example for a digest page. The links move the email out of all its folders too, and the archive link removes the flag. Each link works one time and for 24 hours. **Anybody with the link can use it,** without signing in, so make links only when the user asks. A page must call them with POST. A click on a normal link does nothing.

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

Undo that delete. Both emails were only in the inbox:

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
