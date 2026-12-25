<!-- requires: search_emails -->
---
name: fastmail-search-read
description: Find and read email in Fastmail. Use to check the inbox, search by sender, date, subject, unread or attachment, open an email or a whole conversation, count mail in folders, or see what is new since the last check.
---

# Search and read

## Which tool

| Need | Tool |
|---|---|
| Newest mail in the inbox or another folder, by name | `get_recent_emails` |
| A word anywhere in the mail | `search_emails` |
| Sender, date, folder, unread, attachment, or more than one condition | `advanced_search` |
| Newest mail of a folder, by ID | `list_emails` |
| What changed since the last check | `get_inbox_updates` |
| One email in full | `get_email` |
| The whole conversation | `get_thread` |
| Folder IDs | `list_mailboxes` |
| Number of emails, unread emails | `get_mailbox_stats`, or `get_account_summary` for all |

## Rules

- **Start small.** Ask for 10 to 20 results with `format: "compact"`. It shows the ID, date, sender, subject and a short preview. Then open only the emails that you need.
- **Compact marks:** `*` is unread, `!` is flagged, `[att]` has attachments. Times are in UTC.
- **`search_emails` searches all folders,** also Trash, Sent and Drafts. For one folder, use `advanced_search` with `mailboxId`.
- **Do not write operators into `query`,** such as `from:sam`. Use the fields of `advanced_search`.
- **Dates are full UTC times:** `2026-03-01T00:00:00Z`. Convert the day of the user to UTC.
- **`get_email` and `get_thread` return Markdown without pictures.** `format: "html"` returns the raw data and is long.
- Opening an email does not mark it as read.
- If you find nothing, say which search you did, and try fewer conditions before you say that the email does not exist.

All filters, limits and how to get more results: [references/search-filters.md](references/search-filters.md).

## What is new since the last check

1. Call `get_inbox_updates` without a token. Keep the `queryState` from the answer.
2. Next time pass it as `sinceQueryState`. `added` has the new emails, and `removed` has the IDs that left the inbox.
3. Look at `isFullQuery` and `total`, and then keep the new `queryState`.

- **If `isFullQuery` is `true`, the token was missing or too old.** Then `added` has the newest emails in the folder, old and new. Tell the user that you cannot see exactly what is new. Compare with the IDs or the time of the last check, if you have them.
- **In that case, compare the number of emails in `added` with `total`.** If `total` is higher, emails are missing in the answer, and later calls do not report them. Get the rest before you keep the new `queryState`, or tell the user that the list is not complete.
- To get the rest, use `advanced_search` with the `mailboxId`, as in "More than 100 results" in the reference.
- A change of read or flagged is not reported.

## Examples

Unread mail with attachments from one sender in March:

```json
{"tool": "advanced_search", "arguments": {"from": "billing@example.com", "isUnread": true, "hasAttachment": true, "after": "2026-03-01T00:00:00Z", "before": "2026-04-01T00:00:00Z", "limit": 20, "format": "compact"}}
```

The newest sent mail:

```json
{"tool": "get_recent_emails", "arguments": {"mailboxName": "sent", "limit": 10, "format": "compact"}}
```

A conversation, from the ID of one of its emails:

```json
{"tool": "get_thread", "arguments": {"threadId": "M101"}}
```

Changes since a saved token:

```json
{"tool": "get_inbox_updates", "arguments": {"sinceQueryState": "state-1", "limit": 50}}
```

## Errors

| Answer contains | Do this |
|---|---|
| `Unrecognized key` | The filter name is wrong. The folder filter is `mailboxId`. There is no `offset` or `page`. |
| `Could not find mailbox` | Take the name from `list_mailboxes`. |
| `not found` | The email was deleted, or a draft was edited. Search again. |

## Safety

<!-- include: safety -->
