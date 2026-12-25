# Search filters

## `advanced_search`

All filters are optional. An email must match all that you give.

| Parameter | Type | Meaning |
|---|---|---|
| `query` | text | Text in the email |
| `from` | text | Sender |
| `to` | text | Recipient in To |
| `subject` | text | Text in the subject |
| `mailboxId` | ID | One folder. The ID comes from `list_mailboxes` |
| `isUnread` | true or false | `true`: unread only. `false`: read only |
| `hasAttachment` | true or false | With or without attachments |
| `after` | UTC time | Received at this time or later |
| `before` | UTC time | Received before this time |
| `limit` | number | Default 50, at most 100 |
| `format` | `json` or `compact` | Default `json` |

Results are newest first. The JSON result has `threadId` and the exact `receivedAt`.

## Limits of the lists

| Tool | Default | Most | Folder |
|---|---|---|---|
| `get_recent_emails` | 10 | 50 | `mailboxName`: `inbox`, `sent`, `drafts`, `archive`, `trash`, or a part of the name |
| `search_emails` | 20 | set `limit` | all folders |
| `advanced_search` | 50 | 100 | `mailboxId`, or all folders |
| `list_emails` | 20 | set `limit` | `mailboxId`, or all folders |
| `get_inbox_updates` | 100 | set `limit` | the inbox, or `mailboxId` |

If two folders have a similar name, use the ID and not `mailboxName`.

## More than 100 results

There are no pages. Go back in time, with a small overlap, because emails can have the same time:

1. Call `advanced_search` with `limit: 100` in JSON.
2. Take the `receivedAt` of the last result, add one second, and pass it as `before` in the next call.
3. Leave out the IDs that you already have.
4. Stop when a call returns fewer than 100. Then the list is complete.

If a full page has no new ID, 100 or more emails have the same time. Split the search with another filter, such as `subject` or `mailboxId`, or tell the user that the list is not complete.

## What cannot be searched

- Flagged emails: there is no filter. Look for `!` in the compact list.
- Cc, Bcc, size, header and file name have no filter of their own.
- "Not" and "or": make two searches.
