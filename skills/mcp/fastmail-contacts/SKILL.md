<!-- requires: search_contacts -->
---
name: fastmail-contacts
description: Look up people in the Fastmail address book. Use to find an email address, phone number or postal address, or to check who a person is before writing to them.
---

# Contacts

- `search_contacts` finds a person by name or email. Start here. If nobody is found, try only the first or the last name.
- `get_contact` gives all details of one contact by ID.
- `list_contacts` lists the address book, 50 by default. Use it only when the user wants a list.
- `format: "compact"` is enough for an address. JSON has all fields.
- **If more than one person or address fits, ask the user.** Do not choose for them.
- If the person is not in the contacts, old mail can have the address: `advanced_search` with `from`. Show it to the user before you use it.
- No tool adds, changes or deletes a contact. The user does this in Fastmail.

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
| `Contacts access not available` | The account gives no contact access. Tell the user, and ask for the address. |
| `Contact not found.` | The ID is wrong. Search again. |

## Safety

<!-- include: safety -->
