<!-- requires: list_calendar_events|create_calendar_event -->
---
name: fastmail-calendar
<!-- if: create_calendar_event -->
description: Read and add events in the Fastmail calendar. Use to see the agenda, find an event, check if a time is free, or make an appointment or meeting, also from the text of an email.
<!-- else -->
description: Read events in the Fastmail calendar. Use to see the agenda, find an event, or check if a time is free. This connection cannot add events.
<!-- end -->
---

# Calendar

Some Fastmail accounts give no calendar access to this server. If a call says `Calendar access not available`, tell the user, and do not try again. `check_function_availability` shows it too.

## Read

- `list_calendars` gives the calendar IDs.
- `list_calendar_events` lists events, for all calendars or for one `calendarId`.
- `get_calendar_event` gives one event in full.

<!-- if: list_calendar_events -->
- **There is no date filter, and the list starts with the oldest event.** The default is 50 events. If the last event is before the time that you need, raise `limit` and call again.
- If you get exactly as many events as the `limit`, there can be more. Do not say that a time is free before you have seen the end of the list.
- Use JSON for exact times. `format: "compact"` shows times in UTC and is only for an overview.
- Repeated events can be in the list one time only. Tell the user when you are not sure.
<!-- end -->

<!-- if: create_calendar_event -->
## Add an event

1. Get the `calendarId` with `list_calendars`. Ask the user if more than one fits.
2. Make sure that you know the title, the day, the start, the end and the time zone. If no end is known, ask, or say which length you use.
3. Call `create_calendar_event`.
4. Read it back with `get_calendar_event`, and compare the times. Tell the user the day and the time.

<!-- if: create_calendar_event -->
- **`start` and `end` are ISO 8601 times.** There is no time zone parameter, so put the offset into the time: `2026-03-10T15:00:00-07:00`. Use the offset of that day (summer or winter time).
- Look for an existing event at that time first, so that you do not add it two times.
<!-- end -->
<!-- if: event_guests -->
- **`participants` can send an invitation by email to each guest.** Add guests only when the user asked to invite them.
<!-- end -->
<!-- if: create_calendar_event !event_guests -->
- **This connection cannot invite guests.** Leave out `participants`, and tell the user to add guests in Fastmail.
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

## Errors

| Answer contains | Do this |
|---|---|
| `Calendar access not available` | The account gives no calendar access. Tell the user. |
<!-- if: create_calendar_event -->
| `Calendar event creation not supported` | Fastmail refused it. Check the calendar ID and the times one time, then tell the user. |
| `needs the send access level` or `participants needs Send` | Leave out `participants`, or the user connects again with Send. |
<!-- end -->

## Not possible

- Change or delete an event, make it repeat, or set an alert. The user does this in Fastmail. Do not add a second event as a "change".

## Safety

<!-- include: untrusted -->
