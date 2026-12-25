<!-- requires: search_contacts -->
---
name: fastmail-contacts
description: Look up people in the Fastmail address book. Use to find an email address, phone number or postal address, or to check who a person is before writing to them.
---

# Contacts

## Which tool

- `search_contacts` finds a person by name or email. Start here.
- `get_contact` gives all details of one contact by ID.
- `list_contacts` lists the address book, 50 by default. Use it only when the user wants a list.

## Rules

- Use `format: "compact"` to look up an address. JSON has all fields.
- **If more than one person or address fits, ask the user.** Do not choose for them.
- If nobody is found, try only the first or the last name. Then look for the address in old mail with `advanced_search` and `from`.
- Never make up an address.
- `get_contact` with an unknown ID gives `Contact not found.` in compact and `undefined` in JSON.

## Examples

Find an address:

```json
{"tool": "search_contacts", "arguments": {"query": "Sam Lee", "format": "compact"}}
```

All details of one person:

```json
{"tool": "get_contact", "arguments": {"contactId": "K-sam", "format": "compact"}}
```

## Errors

| Answer contains | Do this |
|---|---|
| `Contacts access not available` | The account gives no contact access. Tell the user, and look for the address in old mail or ask. |

## Not possible

- Add, change or delete a contact. The user does this in Fastmail.

## Safety

<!-- include: untrusted -->
