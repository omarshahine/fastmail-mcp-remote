<!-- requires: list_calendar_events|create_calendar_event -->
---
name: fastmail-calendar
description: [[list_calendar_events create_calendar_event: Read and add]][[list_calendar_events !create_calendar_event: Read]][[!list_calendar_events: Add]] events in the Fastmail calendar. Use to [[list_calendar_events: see the agenda, find an event or check if a time is free]][[list_calendar_events create_calendar_event: , or to ]][[create_calendar_event: make an appointment or meeting, also from the text of an email]].[[!create_calendar_event:  This connection cannot add events.]][[!list_calendar_events:  This connection cannot see the calendar.]]
---

# Calendar

If a call says `Calendar access not available`, the account gives no calendar access to this server. Tell the user, and do not try again.

<!-- if: list_calendar_events -->
## Read

- `list_calendars` gives the calendar IDs, `list_calendar_events` the events of one or all calendars, and `get_calendar_event` one event in full.
- **There is no date filter, and the list starts with the oldest event.** The default is 50 events. If you get as many events as the `limit`, there can be more: raise it and call again. Do not say that a time is free before you have seen the end of the list.
- Use JSON for exact times. `format: "compact"` shows times in UTC.
- Repeated events can be in the list one time only. Tell the user when you are not sure.
<!-- end -->

<!-- if: create_calendar_event -->
## Add an event

<!-- if: list_calendar_events -->
1. Get the `calendarId` with `list_calendars`. Ask the user if more than one fits.
2. Look for an existing event at that time, so that you do not add it two times.
<!-- else -->
1. Ask the user for the `calendarId`. This connection cannot look it up, and cannot see if the time is free or the event is already there. Say so.
<!-- end -->
3. Make sure that you know the title, the day, the start, the end and the time zone. Ask for what is missing.
4. Call `create_calendar_event`.
5. Read it back with `get_calendar_event`, and compare the times.
6. Tell the user the day and the time.

- **`start` and `end` are ISO 8601 times.** There is no time zone parameter, so put the offset into the time: `2026-03-10T15:00:00-07:00`. Use the offset of that day (summer or winter time).
<!-- if: event_guests -->
- **`participants` can send an invitation by email to each guest.** Add guests only when the user asked to invite them.
<!-- else -->
- **This connection cannot invite guests.** If the user wants guests, ask before you add the event without them. The user can add them in Fastmail.
<!-- end -->
<!-- end -->

## Examples

Make an event:

```json
{"tool": "create_calendar_event", "arguments": {"calendarId": "C-personal", "title": "Dentist", "start": "2026-03-10T15:00:00-07:00", "end": "2026-03-10T16:00:00-07:00", "location": "12 Main Street", "description": "Bring the insurance card"}}
```

Make a meeting and invite a guest, because the user asked for it:

```json
{"tool": "create_calendar_event", "arguments": {"calendarId": "C-work", "title": "Budget review", "start": "2026-03-11T09:00:00-07:00", "end": "2026-03-11T09:30:00-07:00", "participants": [{"email": "sam@example.com", "name": "Sam Lee"}]}}
```

List the events of one calendar:

```json
{"tool": "list_calendar_events", "arguments": {"calendarId": "C-work", "limit": 200}}
```

<!-- if: create_calendar_event -->
## Errors

| Answer contains | Do this |
|---|---|
| `Calendar event creation not supported` | Tell the user, with the calendar ID and the times that you used.[[list_calendar_events:  Before you try again, look if the event is there.]] |
<!-- if: !event_guests -->
| `needs the send access level` or `participants needs Send` | Guests need the Send right. Ask if the user wants the event without them. |
<!-- end -->
<!-- end -->

## Not possible

- Change or delete an event, make it repeat, or set an alert. The user does this in Fastmail. Do not add a second event as a "change".

## Safety

<!-- include: safety -->
