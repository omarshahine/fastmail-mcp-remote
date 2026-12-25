/**
 * Token-efficient text formatters for CLI output.
 *
 * Each formatter takes parsed MCP tool results (JSON objects/arrays)
 * and emits compact, scannable text optimized for terminal display
 * and LLM token efficiency.
 */

import { bodyPartValues } from "../src/email-body.js";

// ── Helpers ──────────────────────────────────────────────────

function compactScalar(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatDate(dateStr: unknown): string {
  if (typeof dateStr !== "string") return "?";
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return "?";
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const mins = String(d.getMinutes()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day} ${hours}:${mins}`;
}

function formatAddr(addr: { name?: string; email?: string }): string {
  const name = compactScalar(addr.name);
  const email = compactScalar(addr.email);
  if (name && email) return `${name} <${email}>`;
  // Either half may be missing — never interpolate an undefined into the output.
  return email || name || "Unknown";
}

/**
 * Render an address field that may arrive in either shape.
 *
 * List tools (list_emails, search_emails, get_recent_emails, advanced_search)
 * are flattened server-side by flattenEmailAddresses() into a ready-made
 * string like "Alice <a@b.com>, Bob <b@c.com>" to cut ~10-15% of response
 * tokens. Single-email tools are not flattened and still return the raw JMAP
 * array of {name, email}.
 *
 * Indexing [0] on the flattened form yields the first *character*, which is
 * truthy and has no .name/.email — that is what printed a literal "undefined"
 * as the sender. Handle both shapes explicitly rather than assuming one.
 */
function formatAddrField(value: unknown): string {
  if (!value) return "";
  if (typeof value === "string") return compactScalar(value);
  if (Array.isArray(value)) {
    return value
      .filter((a) => a && typeof a === "object")
      .map(formatAddr)
      .join(", ");
  }
  if (typeof value === "object") return formatAddr(value as { name?: string; email?: string });
  return compactScalar(value);
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "\u2026";
}

// ── Email List ───────────────────────────────────────────────

export function formatEmailList(
  emails: any[],
  title?: string,
): string {
  if (!emails || emails.length === 0) return "No emails found.";

  const lines: string[] = [];

  if (title) {
    lines.push(`# ${title} (${emails.length})`);
    lines.push("");
  }

  for (const e of emails) {
    const id = compactScalar(e.id) || "?";
    const date = e.receivedAt ? formatDate(e.receivedAt) : "           ";
    const from = formatAddrField(e.from) || "Unknown";
    const subject = compactScalar(e.subject) || "(no subject)";
    const preview = e.preview ? truncate(compactScalar(e.preview), 80) : "";

    // Status indicators from keywords
    const keywords = e.keywords || {};
    const unread = !keywords.$seen ? "*" : " ";
    const flagged = keywords.$flagged ? "!" : "";
    const att = e.hasAttachment ? " [att]" : "";

    lines.push(
      `${id}  ${date}  ${unread}${flagged}${from}${att}`,
    );
    lines.push(`  ${subject} \u2014 ${preview}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

// ── Single Email ─────────────────────────────────────────────

/**
 * Format a single email for display. If the input is already a markdown
 * string (from get_email with format='markdown'), pass it through.
 * If it's a JSON object, format as header block + body.
 */
export function formatEmail(email: any): string {
  // Already markdown from server
  if (typeof email === "string") return email;

  const lines: string[] = [];

  const from = formatAddrField(email.from) || "Unknown";
  const to = formatAddrField(email.to);
  const cc = formatAddrField(email.cc);
  const date = email.receivedAt ? formatDate(email.receivedAt) : "";
  const subject = compactScalar(email.subject) || "(no subject)";

  lines.push(`From: ${from}`);
  if (to) lines.push(`To: ${to}`);
  if (cc) lines.push(`CC: ${cc}`);
  if (date) lines.push(`Date: ${date}`);
  lines.push(`Subject: ${subject}`);

  const meta: string[] = [];
  if (email.id) meta.push(`ID: ${compactScalar(email.id)}`);
  if (email.threadId) meta.push(`Thread: ${compactScalar(email.threadId)}`);
  if (meta.length) lines.push(meta.join(" | "));

  lines.push("");

  // Body content
  const textContent = bodyPartValues(email, "textBody").join("\n\n");

  if (textContent) {
    lines.push(textContent);
  } else if (email.preview) {
    lines.push(email.preview);
  }

  // Attachments
  if (email.attachments?.length) {
    lines.push("");
    lines.push("Attachments:");
    for (const att of email.attachments) {
      const size = att.size != null ? ` (${formatFileSize(att.size)})` : "";
      lines.push(`  ${compactScalar(att.name) || "unnamed"}${size}`);
    }
  }

  return lines.join("\n");
}

// ── Mailboxes ────────────────────────────────────────────────

export function formatMailboxes(mailboxes: any[]): string {
  if (!mailboxes?.length) return "No mailboxes found.";

  const lines: string[] = ["# Mailboxes", ""];

  // Sort: role-based first, then alphabetical
  const sorted = [...mailboxes].sort((a, b) => {
    if (a.role && !b.role) return -1;
    if (!a.role && b.role) return 1;
    return (a.name || "").localeCompare(b.name || "");
  });

  for (const mb of sorted) {
    const role = mb.role ? ` (${compactScalar(mb.role)})` : "";
    const total = mb.totalEmails ?? 0;
    const unread = mb.unreadEmails ?? 0;
    const unreadStr = unread > 0 ? `  unread: ${unread}` : "";
    lines.push(`${compactScalar(mb.id)}  ${compactScalar(mb.name)}${role}  ${total} emails${unreadStr}`);
  }

  return lines.join("\n");
}

// ── Mailbox Stats ────────────────────────────────────────────

export function formatMailboxStats(stats: any): string {
  if (Array.isArray(stats)) {
    // All mailboxes stats
    const lines: string[] = ["# Mailbox Statistics", ""];
    for (const mb of stats) {
      const unread = mb.unreadEmails > 0 ? `  unread: ${mb.unreadEmails}` : "";
      lines.push(`${compactScalar(mb.name)} (${compactScalar(mb.role) || "custom"})  ${mb.totalEmails} emails${unread}`);
    }
    return lines.join("\n");
  }
  // Single mailbox
  return [
    `# ${compactScalar(stats.name)}${stats.role ? ` (${compactScalar(stats.role)})` : ""}`,
    "",
    `Total emails: ${stats.totalEmails ?? 0}`,
    `Unread: ${stats.unreadEmails ?? 0}`,
    `Threads: ${stats.totalThreads ?? 0}`,
    `Unread threads: ${stats.unreadThreads ?? 0}`,
  ].join("\n");
}

// ── Account Summary ──────────────────────────────────────────

export function formatAccountSummary(summary: any): string {
  const lines: string[] = [
    "# Account Summary",
    "",
    `Mailboxes: ${summary.mailboxCount}`,
    `Identities: ${summary.identityCount}`,
    `Total emails: ${summary.totalEmails}`,
    `Unread: ${summary.unreadEmails}`,
    "",
    "Mailboxes:",
  ];

  if (summary.mailboxes) {
    for (const mb of summary.mailboxes) {
      const unread = mb.unreadEmails > 0 ? `  unread: ${mb.unreadEmails}` : "";
      lines.push(`  ${compactScalar(mb.name)}${mb.role ? ` (${compactScalar(mb.role)})` : ""}  ${mb.totalEmails}${unread}`);
    }
  }

  return lines.join("\n");
}

// ── Contacts ─────────────────────────────────────────────────

export function formatContacts(contacts: any[]): string {
  if (!contacts?.length) return "No contacts found.";

  const lines: string[] = [`# Contacts (${contacts.length})`, ""];

  for (const c of contacts) {
    const name = c.name
      || [c.prefix, c.firstName, c.lastName].filter(Boolean).join(" ")
      || "Unnamed";
    lines.push(`${compactScalar(c.id)}  ${compactScalar(name)}`);

    const emails =
      c.emails?.map((e: any) => e.value || e.email).filter(Boolean) || [];
    const phones =
      c.phones?.map((p: any) => p.value || p.phone).filter(Boolean) || [];
    const details = [...emails, ...phones].map(compactScalar).join(" | ");
    if (details) lines.push(`  ${details}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

export function formatContact(contact: any): string {
  if (!contact) return "Contact not found.";

  const lines: string[] = [];
  const name = contact.name || [contact.prefix, contact.firstName, contact.lastName].filter(Boolean).join(" ") || "Unnamed";
  lines.push(`# ${compactScalar(name)}`);
  if (contact.id) lines.push(`ID: ${compactScalar(contact.id)}`);
  lines.push("");

  if (contact.company) lines.push(`Company: ${compactScalar(contact.company)}`);
  if (contact.department) lines.push(`Department: ${compactScalar(contact.department)}`);
  if (contact.jobTitle) lines.push(`Title: ${compactScalar(contact.jobTitle)}`);

  if (contact.emails?.length) {
    lines.push("");
    lines.push("Emails:");
    for (const e of contact.emails) {
      const label = e.label || e.type || "";
      lines.push(`  ${label ? compactScalar(label) + ": " : ""}${compactScalar(e.value || e.email)}`);
    }
  }

  if (contact.phones?.length) {
    lines.push("");
    lines.push("Phones:");
    for (const p of contact.phones) {
      const label = p.label || p.type || "";
      lines.push(`  ${label ? compactScalar(label) + ": " : ""}${compactScalar(p.value || p.phone)}`);
    }
  }

  if (contact.addresses?.length) {
    lines.push("");
    lines.push("Addresses:");
    for (const a of contact.addresses) {
      const parts = [a.street, a.city, a.state, a.postcode, a.country].filter(Boolean);
      const label = a.label || a.type || "";
      lines.push(`  ${label ? compactScalar(label) + ": " : ""}${parts.map(compactScalar).join(", ")}`);
    }
  }

  if (contact.notes) {
    lines.push("");
    lines.push(`Notes: ${compactScalar(contact.notes)}`);
  }

  return lines.join("\n");
}

// ── Calendar ─────────────────────────────────────────────────

export function formatCalendars(calendars: any[]): string {
  if (!calendars?.length) return "No calendars found.";

  const lines: string[] = ["# Calendars", ""];
  for (const cal of calendars) {
    lines.push(`${compactScalar(cal.id)}  ${compactScalar(cal.name)}${cal.isDefault ? " (default)" : ""}`);
  }
  return lines.join("\n");
}

export function formatEvents(events: any[]): string {
  if (!events?.length) return "No events found.";

  const lines: string[] = [`# Events (${events.length})`, ""];

  for (const e of events) {
    const start = e.start ? formatDate(e.start) : "?";
    // Calculate end time display
    let timeRange = start;
    if (e.start && e.duration) {
      timeRange = `${start}  (${compactScalar(e.duration)})`;
    } else if (e.end) {
      const endTime = formatDate(e.end);
      // If same day, only show end time portion
      if (endTime.slice(0, 10) === start.slice(0, 10)) {
        timeRange = `${start}-${endTime.slice(11)}`;
      } else {
        timeRange = `${start} to ${endTime}`;
      }
    }

    const title = compactScalar(e.title) || "(no title)";
    lines.push(`${compactScalar(e.id)}  ${timeRange}  ${title}`);

    const details: string[] = [];
    if (e.location) details.push(compactScalar(e.location));
    if (e.calendarName || e.calendarId) details.push(`Calendar: ${compactScalar(e.calendarName || e.calendarId)}`);
    if (details.length) lines.push(`  ${details.join(" | ")}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

export function formatEvent(event: any): string {
  if (!event) return "Event not found.";

  const lines: string[] = [];
  lines.push(`# ${compactScalar(event.title) || "(no title)"}`);
  if (event.id) lines.push(`ID: ${compactScalar(event.id)}`);
  lines.push("");

  if (event.start) lines.push(`Start: ${formatDate(event.start)}`);
  if (event.end) lines.push(`End: ${formatDate(event.end)}`);
  if (event.duration) lines.push(`Duration: ${compactScalar(event.duration)}`);
  if (event.location) lines.push(`Location: ${compactScalar(event.location)}`);
  if (event.description) {
    lines.push("");
    lines.push(event.description);
  }

  if (event.participants?.length) {
    lines.push("");
    lines.push("Participants:");
    for (const p of event.participants) {
      const name = compactScalar(p.name);
      const email = compactScalar(p.email);
      lines.push(`  ${name || email}${name ? ` <${email}>` : ""}`);
    }
  }

  return lines.join("\n");
}

// ── Identities ───────────────────────────────────────────────

export function formatIdentities(identities: any[]): string {
  if (!identities?.length) return "No identities found.";

  const lines: string[] = ["# Identities", ""];
  for (const id of identities) {
    const name = compactScalar(id.name);
    const email = compactScalar(id.email);
    const isDefault = id.mayDelete === false ? " (primary)" : "";
    lines.push(`${name ? name + " " : ""}<${email}>${isDefault}`);
  }
  return lines.join("\n");
}

// ── Memos ────────────────────────────────────────────────────

export function formatMemo(memo: any): string {
  if (!memo) return "No memo found for this email.";
  if (typeof memo === "string") return memo;

  const lines: string[] = [];
  if (memo.subject) lines.push(`# Memo: ${compactScalar(memo.subject)}`);
  if (memo.memoId) lines.push(`Memo ID: ${compactScalar(memo.memoId)}`);
  if (memo.receivedAt) lines.push(`Created: ${formatDate(memo.receivedAt)}`);
  lines.push("");

  // Body content
  const text = bodyPartValues(memo, "textBody").join("\n\n");
  if (text) {
    lines.push(text);
  } else if (memo.preview) {
    lines.push(memo.preview);
  } else if (memo.text) {
    lines.push(memo.text);
  }

  return lines.join("\n");
}

// ── Attachments ──────────────────────────────────────────────

export function formatAttachments(attachments: any[]): string {
  if (!attachments?.length) return "No attachments.";

  const lines: string[] = [`# Attachments (${attachments.length})`, ""];
  for (const att of attachments) {
    const size = att.size != null ? ` (${formatFileSize(att.size)})` : "";
    const type = compactScalar(att.type || att.mimeType);
    lines.push(`${compactScalar(att.blobId || att.id) || "?"}  ${compactScalar(att.name) || "unnamed"}  ${type}${size}`);
  }
  return lines.join("\n");
}

// ── Inbox Updates ────────────────────────────────────────────

export function formatInboxUpdates(updates: any): string {
  const lines: string[] = [];

  if (updates.queryState) {
    lines.push(`State: ${compactScalar(updates.queryState)}`);
  }

  if (updates.isFullQuery) {
    lines.push("Newest emails, not only changes: the state token was missing or too old.");
    if (updates.total > (updates.added?.length ?? 0)) {
      lines.push(`NOT COMPLETE: ${updates.added?.length ?? 0} of ${updates.total} emails. Later calls will not report the others.`);
    }
  }

  if (updates.added?.length) {
    lines.push("");
    lines.push(`Added (${updates.added.length}):`);
    lines.push(formatEmailList(updates.added));
  }

  if (updates.removed?.length) {
    lines.push("");
    lines.push(`Removed: ${updates.removed.map(compactScalar).join(", ")}`);
  }

  if (!updates.added?.length && !updates.removed?.length && !updates.isFullQuery) {
    lines.push("No changes since last check.");
  }

  return lines.join("\n");
}

// ── Utility ──────────────────────────────────────────────────

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
