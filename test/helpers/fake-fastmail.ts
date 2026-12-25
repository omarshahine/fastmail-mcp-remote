/**
 * An in-memory Fastmail with the JMAP methods that this server calls. It holds
 * only made-up mail. Unknown methods, filters and references are errors, so a
 * wrong call fails here as it would at Fastmail.
 */

type Json = Record<string, any>;

const HOST = "https://api.fastmail.com";
const ACCOUNT = "u-fake";
export const PRIMARY = "alex@example.com";
/** Emails from reports@example.com in the archive. */
export const REPORTS = 130;
export const PDF = "%PDF-1.4\n%%EOF\n";

interface Email extends Json {
  id: string;
  threadId: string;
  mailboxIds: Record<string, true>;
  keywords: Record<string, true>;
  receivedAt: string;
  text?: string;
  html?: string;
  /** JMAP body lists and values for a mail that has more than one text. */
  parts?: Json;
  attachments: Json[];
}

const address = (email: string, name: string | null = null) => ({ name, email });
const ALEX = address(PRIMARY, "Alex Doe");
const SAM = address("sam@example.com", "Sam Lee");
const KIM = address("kim@example.com", "Kim Park");

/** The quote as `reply_to_email` writes it. */
export function serverQuote(attribution: string, text: string, html: string): { text: string; html: string } {
  return {
    text: `\n\n${attribution}\n\n${text.split("\n").map((line) => `> ${line}`).join("\n")}`,
    html: `\n<br><br>\n<div style="color: #666;">${attribution.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>\n<blockquote type="cite" style="margin: 10px 0 0 0; padding: 0 0 0 10px; border-left: 2px solid #ccc;">\n${html}\n</blockquote>`,
  };
}

const MAILBOXES = [
  ["P-inbox", "Inbox", "inbox"], ["P-archive", "Archive", "archive"], ["P-drafts", "Drafts", "drafts"],
  ["P-sent", "Sent", "sent"], ["P-trash", "Trash", "trash"], ["P-memos", "Memos", "memos"], ["P-receipts", "Receipts", null],
] as const;

export class FakeFastmail {
  emails = new Map<string, Email>();
  events: Json[] = [];
  submissions: Json[] = [];
  /** Every method call, for assertions. */
  calls: [string, Json][] = [];
  private blobs = new Map<string, { bytes: Uint8Array; type: string }>();
  private snapshots = new Map<string, Map<string, string[]>>();
  /** Creation ids of the request that runs now. JMAP keeps them only for that request. */
  private made = new Map<string, string>();
  /** Take each submission, but lose the answer and do not show the mail in Sent, as a slow server does. */
  loseSubmissions = false;
  private counter = 300;
  private state = 0;

  constructor() {
    this.putBlob("B-invoice", new TextEncoder().encode(PDF), "application/pdf");
    this.putBlob("B-logo", new Uint8Array([137, 80, 78, 71]), "image/png");
    this.putBlob("B-plan", new Uint8Array(3 * 1024 * 1024), "application/pdf");
    this.putBlob("B-salaries", new TextEncoder().encode("name,salary\n"), "text/csv");
    const seed = (id: string, mailbox: string, fields: Json) => this.emails.set(id, {
      id, threadId: `T-${id}`, mailboxIds: { [mailbox]: true }, keywords: {}, to: [ALEX], cc: [], bcc: [], replyTo: null,
      attachments: [], messageId: [`${id.toLowerCase()}@mail.example.com`], inReplyTo: null, references: null, ...fields,
    } as unknown as Email);

    seed("M100", "P-sent", {
      threadId: "T-M101", from: [ALEX], to: [SAM], cc: [KIM], subject: "Planning meeting", keywords: { $seen: true },
      receivedAt: "2026-03-02T09:00:00Z", text: "Hi Sam,\n\nShall we meet next week to plan the budget?\n\nAlex",
    });
    seed("M101", "P-inbox", {
      from: [SAM], cc: [KIM], subject: "Re: Planning meeting", receivedAt: "2026-03-03T10:15:00Z",
      inReplyTo: ["m100@mail.example.com"], references: ["m100@mail.example.com"],
      text: "Hi Alex,\n\nDoes Tuesday at 3 pm work for you?\n\nSam",
      html: "<p>Hi Alex,</p><p>Does <b>Tuesday at 3 pm</b> work for you?</p><p>Sam</p>",
    });
    seed("M102", "P-inbox", {
      from: [address("billing@example.com", "Example Billing")], subject: "Invoice 4711", receivedAt: "2026-03-04T08:00:00Z",
      text: "Your invoice 4711 over 45 USD is attached.",
      html: '<p><img src="cid:logo"></p><p>Your invoice <b>4711</b> over 45 USD is attached.</p>',
      attachments: [
        this.part("B-invoice", "invoice-4711.pdf"),
        { ...this.part("B-logo", "logo.png"), partId: "logo", disposition: "inline", cid: "logo" },
      ],
    });
    seed("M103", "P-inbox", {
      from: [address("news@example.com", "Example News")], subject: "Weekly news", keywords: { $seen: true },
      receivedAt: "2026-03-01T07:00:00Z", html: "<h1>Weekly news</h1><p>Nothing happened.</p>",
    });
    // A file that is too large for an inline download, next to private text and a second file.
    seed("M105", "P-inbox", {
      from: [SAM], subject: "Floor plan and salaries", keywords: { $seen: true }, receivedAt: "2026-02-20T09:00:00Z",
      text: "Hi Alex,\n\nHere is the floor plan. The salary list is only for you.\n\nSam",
      attachments: [this.part("B-plan", "floor-plan.pdf"), this.part("B-salaries", "salaries.csv")],
    });
    // In two folders, and already read and flagged.
    seed("M104", "P-inbox", {
      mailboxIds: { "P-inbox": true, "P-receipts": true }, keywords: { $seen: true, $flagged: true },
      from: [address("shop@example.com", "Example Shop")], subject: "Receipt 88", receivedAt: "2026-02-27T12:00:00Z",
      text: "Thank you for your order. You paid 12 USD.",
    });
    // More than one page from one sender. Reports 30 and 31 came at the same time, on both sides of the page edge.
    for (let n = 1; n <= REPORTS; n++) {
      seed(`R${String(n).padStart(3, "0")}`, "P-archive", {
        from: [address("reports@example.com", "Example Reports")], subject: `Report ${n}`, keywords: { $seen: true },
        receivedAt: new Date(Date.UTC(2025, 0, n === 31 ? 30 : n, 6)).toISOString().replace(".000", ""), text: `Report number ${n}.`,
      });
    }
    seed("M900", "P-memos", {
      from: [ALEX], to: null, subject: "Weekly news", keywords: { $seen: true, $memo: true },
      inReplyTo: ["m103@mail.example.com"], receivedAt: "2026-03-01T08:00:00Z", text: "Ask Kim if we still need this.",
    });
    const planning = serverQuote("On Mar 3, 2026, at 10:15 AM, Sam Lee <sam@example.com> wrote:",
      "Hi Alex,\n\nDoes Tuesday at 3 pm work for you?\n\nSam", "<p>Hi Alex,</p><p>Does <b>Tuesday at 3 pm</b> work for you?</p><p>Sam</p>");
    seed("D201", "P-drafts", {
      threadId: "T-M101", from: [ALEX], to: [SAM], subject: "Re: Planning meeting", keywords: { $draft: true },
      inReplyTo: ["m101@mail.example.com"], references: ["m100@mail.example.com", "m101@mail.example.com"],
      receivedAt: "2026-03-03T11:00:00Z",
      text: `Hi Sam,\n\nTuesday is good.\n\nAlex${planning.text}`,
      html: `<div><p>Hi Sam,</p><p><strong>Tuesday</strong> is good.</p><p>Alex</p></div>${planning.html}`,
    });
    seed("D202", "P-drafts", {
      from: [ALEX], to: [KIM], subject: "Report", keywords: { $draft: true },
      receivedAt: "2026-03-04T12:00:00Z", text: "Hi Kim,\n\nHere is the report.\n\nAlex",
    });
    // Simple formatting, with words that make the server add a warning to the text.
    seed("D203", "P-drafts", {
      from: [ALEX], to: [KIM], subject: "Demo setup", keywords: { $draft: true }, receivedAt: "2026-03-04T13:00:00Z",
      text: "Hi Kim,\n\nPlease run npm install before the demo.\nThe demo starts at 10.\n\nAlex",
      html: "<p>Hi Kim,</p><p>Please <strong>run npm install</strong> before the demo.</p><p>The demo starts at 10.</p><p>Alex</p>",
    });
    // Formatting that Markdown cannot hold.
    seed("D204", "P-drafts", {
      from: [ALEX], to: [SAM], subject: "Party invitation", keywords: { $draft: true }, receivedAt: "2026-03-04T14:00:00Z",
      text: "You are invited!\nThe party starts at 7 pm.",
      html: '<div style="background:#fde;font-family:Georgia"><h1 style="color:#b05">You are invited!</h1><p style="font-size:18px">The party starts at 7 pm.</p></div>',
    });
    // A reply to M105 without the sentence about the salaries, still in the form that this server writes.
    const shortened = serverQuote("On Feb 20, 2026, at 9:00 AM, Sam Lee <sam@example.com> wrote:", "Here is the floor plan.", "<p>Here is the floor plan.</p>");
    seed("D205", "P-drafts", {
      from: [ALEX], to: [SAM], cc: [KIM], subject: "Re: Floor plan and salaries", keywords: { $draft: true }, receivedAt: "2026-03-05T09:00:00Z",
      inReplyTo: ["m105@mail.example.com"], references: ["m105@mail.example.com"],
      text: `Hi Sam,\n\nThank you, the plan is good.\n\nAlex${shortened.text}`,
      html: `<div style="white-space: pre-wrap;">Hi Sam,\n\nThank you, the plan is good.\n\nAlex</div>${shortened.html}`,
    });
    // The same after Fastmail saved it with its own HTML. The source of this one is deleted.
    seed("D206", "P-drafts", {
      from: [ALEX], to: [KIM], subject: "Re: Office keys", keywords: { $draft: true }, receivedAt: "2026-03-05T10:00:00Z",
      inReplyTo: ["deleted@mail.example.com"], references: ["deleted@mail.example.com"],
      text: "Hi Kim,\n\nI have the keys.\n\nOn Thu, 5 Mar 2026, at 08:00, Kim Park wrote:\n> Who has the office keys?",
      html: '<!DOCTYPE html><html><body><div>Hi Kim,</div><div><br></div><div>I have the keys.</div><div><br></div><div>On Thu, 5 Mar 2026, at 08:00, Kim Park wrote:</div><blockquote type="cite" id="qt"><div>Who has the office keys?</div></blockquote></body></html>',
    });
    // Made in Fastmail, with colors, a picture in the text, a file and a Reply-To address.
    seed("D207", "P-drafts", {
      from: [ALEX], to: [KIM], cc: [SAM], bcc: [address("lee@example.com")], replyTo: [address("alex.work@example.com")],
      subject: "Garden photos", keywords: { $draft: true, $seen: true }, receivedAt: "2026-03-05T11:00:00Z",
      text: "Hi Kim,\n\nthe garden in spring.\n\nAlex",
      html: '<!DOCTYPE html><html><body><div style="color:#060">Hi Kim,</div><div><img src="cid:garden"></div><div>the garden in <b>spring</b>.</div><div>Alex</div></body></html>',
      attachments: [this.part("B-salaries", "plants.csv"), { ...this.part("B-logo", "garden.png"), partId: "garden", disposition: "inline", cid: "garden" }],
    });
    this.events.push({ id: "E-1", calendarId: "C-work", title: "Team call", description: "", start: "2026-03-09T09:00:00-07:00", end: "2026-03-09T09:30:00-07:00", location: "", participants: [] });
    this.changed();
  }

  /** The emails of one mailbox, newest first. */
  in(mailboxId: string): Email[] {
    return [...this.emails.values()].filter((email) => email.mailboxIds[mailboxId])
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  }

  blobText(blobId: string): string {
    return new TextDecoder().decode(this.blobs.get(blobId)?.bytes);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== HOST) return new Response(`The fake serves no ${url.origin}`, { status: 502 });
    if (!request.headers.get("Authorization")) return new Response("Unauthorized", { status: 401 });
    if (url.pathname === "/jmap/session") {
      return Response.json({
        apiUrl: `${HOST}/jmap/api/`, uploadUrl: `${HOST}/jmap/upload/{accountId}/`,
        downloadUrl: `${HOST}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
        accounts: { [ACCOUNT]: { name: PRIMARY } },
        capabilities: Object.fromEntries(["core", "mail", "submission", "contacts", "calendars"].map((name) => [`urn:ietf:params:jmap:${name}`, {}])),
      });
    }
    if (url.pathname.startsWith("/jmap/upload/")) {
      const bytes = new Uint8Array(await request.arrayBuffer());
      const type = request.headers.get("Content-Type") ?? "application/octet-stream";
      const blobId = `B-${++this.counter}`;
      this.putBlob(blobId, bytes, type);
      return Response.json({ accountId: ACCOUNT, blobId, type, size: bytes.length }, { status: 201 });
    }
    if (url.pathname.startsWith("/jmap/download/")) {
      const blob = this.blobs.get(url.pathname.split("/")[4]);
      return blob ? new Response(blob.bytes as BodyInit, { headers: { "Content-Type": blob.type } }) : new Response("Not found", { status: 404 });
    }
    if (url.pathname !== "/jmap/api/") return new Response("Not found", { status: 404 });

    const { methodCalls } = await request.json() as { methodCalls: [string, Json, string][] };
    const responses: [string, Json, string][] = [];
    this.made.clear();
    for (const [name, args, id] of methodCalls) {
      this.calls.push([name, args]);
      try {
        responses.push([name, this.run(name, this.resolve(args, responses)), id]);
      } catch (error) {
        responses.push(["error", { type: "invalidArguments", description: String(error) }, id]);
      }
    }
    if (this.loseSubmissions && methodCalls.some(([name]) => name === "EmailSubmission/set")) return new Response("Gateway Timeout", { status: 504 });
    return Response.json({ methodResponses: responses });
  }

  private putBlob(id: string, bytes: Uint8Array, type: string) {
    this.blobs.set(id, { bytes, type });
  }

  private part(blobId: string, name: string): Json {
    const blob = this.blobs.get(blobId);
    if (!blob) throw new Error(`Unknown blob ${blobId}`);
    return { partId: blobId, blobId, name, type: blob.type, size: blob.bytes.length, disposition: "attachment", cid: null };
  }

  private changed() {
    this.snapshots.set(`state-${++this.state}`, new Map([...this.emails].map(([id, email]) => [id, Object.keys(email.mailboxIds)])));
  }

  /** Back references: `#ids: { resultOf, path }`. */
  private resolve(args: Json, responses: [string, Json, string][]): Json {
    const reference = args["#ids"];
    if (!reference) return args;
    const source = responses.find(([name, , id]) => id === reference.resultOf && name === reference.name);
    if (!source) throw new Error("invalidResultReference");
    const ids = reference.path === "/ids" ? source[1].ids : source[1].list.flatMap((thread: Json) => thread.emailIds);
    return { ...args, ids };
  }

  private run(name: string, args: Json): Json {
    if (args.accountId !== ACCOUNT) throw new Error("accountNotFound");
    switch (name) {
      case "Mailbox/get": return pick(MAILBOXES.map(([id, label, role]) => {
        const emails = this.in(id);
        const unread = emails.filter((email) => !email.keywords.$seen);
        const threads = (list: Email[]) => new Set(list.map((email) => email.threadId)).size;
        return { id, name: label, role, parentId: null, totalEmails: emails.length, unreadEmails: unread.length, totalThreads: threads(emails), unreadThreads: threads(unread) };
      }), args.ids);
      case "Identity/get": return pick([
        { id: "I-1", name: "Alex Doe", email: PRIMARY, mayDelete: false, textSignature: "Alex Doe", htmlSignature: "" },
        { id: "I-2", name: "Alex Doe", email: "alex.work@example.com", mayDelete: true, textSignature: "", htmlSignature: "" },
      ]);
      case "Email/query": {
        const found = [...this.emails.values()].filter((email) => this.matches(email, args.filter ?? {}))
          .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        return { ids: found.slice(0, args.limit).map((email) => email.id), queryState: `state-${this.state}`, total: found.length };
      }
      case "Email/queryChanges": {
        const before = this.snapshots.get(args.sinceQueryState);
        if (!before) throw new Error("cannotCalculateChanges");
        const box = args.filter.inMailbox;
        const old = [...before].filter(([, boxes]) => boxes.includes(box)).map(([id]) => id);
        const now = this.in(box).map((email) => email.id);
        return {
          newQueryState: `state-${this.state}`, total: now.length,
          added: now.filter((id) => !old.includes(id)).map((id, index) => ({ id, index })),
          removed: old.filter((id) => !now.includes(id)),
        };
      }
      case "Email/get": return pick([...this.emails.values()].map((email) => this.view(email, args)), args.ids);
      case "Email/set": return this.setEmails(args);
      case "Thread/get": return pick([...new Set([...this.emails.values()].map((email) => email.threadId))].map((id) => ({
        id, emailIds: [...this.emails.values()].filter((email) => email.threadId === id)
          .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)).map((email) => email.id),
      })), args.ids);
      case "EmailSubmission/set": {
        const { envelope, emailId: reference } = args.create.submission;
        // `#draft` is the email that the same request made.
        const emailId = reference.startsWith("#") ? this.made.get(reference.slice(1)) : reference;
        const email = this.emails.get(emailId);
        if (!email) return { notCreated: { submission: { type: "invalidProperties", description: "emailId" } } };
        this.submissions.push({ emailId, envelope });
        if (!this.loseSubmissions) Object.assign(email, structuredClone(args.onSuccessUpdateEmail["#submission"]));
        this.changed();
        return { created: { submission: { id: `S-${++this.counter}` } } };
      }
      case "Contact/query": case "Contact/get": {
        const contacts = [
          { id: "K-sam", name: "Sam Lee", emails: [{ type: "work", value: SAM.email, email: SAM.email }], phones: [], addresses: [], notes: "" },
          { id: "K-kim", name: "Kim Park", emails: [{ type: "work", value: KIM.email, email: KIM.email }], phones: [], addresses: [], notes: "" },
        ];
        if (name === "Contact/get") return pick(contacts, args.ids);
        const text = String(args.filter?.text ?? "").toLowerCase();
        return { ids: contacts.filter((contact) => JSON.stringify(contact).toLowerCase().includes(text)).map(({ id }) => id).slice(0, args.limit) };
      }
      case "Calendar/get": return pick([{ id: "C-personal", name: "Personal" }, { id: "C-work", name: "Work" }]);
      case "CalendarEvent/query": return {
        ids: this.events.filter((event) => !args.filter?.inCalendar || event.calendarId === args.filter.inCalendar)
          .sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).slice(0, args.limit).map((event) => event.id),
      };
      case "CalendarEvent/get": return pick(this.events, args.ids);
      case "CalendarEvent/set": {
        const event = { id: `E-${++this.counter}`, ...args.create.newEvent };
        if (!["C-personal", "C-work"].includes(event.calendarId) || Number.isNaN(Date.parse(event.start)) || Number.isNaN(Date.parse(event.end))) {
          return { notCreated: { newEvent: { type: "invalidProperties" } } };
        }
        this.events.push(event);
        return { created: { newEvent: { id: event.id } } };
      }
      default: throw new Error(`unknownMethod ${name}`);
    }
  }

  private matches(email: Email, filter: Json): boolean {
    if (filter.operator) {
      const results = filter.conditions.map((condition: Json) => this.matches(email, condition));
      return filter.operator === "AND" ? results.every(Boolean) : results.some(Boolean);
    }
    const has = (value: unknown, text: string) => JSON.stringify(value ?? "").toLowerCase().includes(text.toLowerCase());
    return Object.entries(filter).every(([key, value]) => {
      switch (key) {
        case "inMailbox": return email.mailboxIds[value] === true;
        case "text": return has([email.from, email.to, email.cc, email.subject, email.text, email.html], value);
        case "from": case "to": case "cc": case "bcc": case "subject": return has(email[key], value);
        case "hasAttachment": return this.files(email).length > 0 === value;
        case "hasKeyword": return value === undefined || email.keywords[value] === true;
        case "notKeyword": return email.keywords[value] !== true;
        case "after": return email.receivedAt >= new Date(value).toISOString().replace(".000", "");
        case "before": return email.receivedAt < new Date(value).toISOString().replace(".000", "");
        case "header": return has(value[0].toLowerCase() === "message-id" ? email.messageId : email.inReplyTo, value[1]);
        default: throw new Error(`unsupportedFilter ${key}`);
      }
    });
  }

  private files(email: Email) {
    return email.attachments.filter((part) => part.disposition !== "inline");
  }

  private view(email: Email, args: Json): Json {
    const text = { partId: "text", type: "text/plain", blobId: `${email.id}-text`, size: email.text?.length };
    const html = { partId: "html", type: "text/html", blobId: `${email.id}-html`, size: email.html?.length };
    const full: Json = {
      ...email, blobId: `G-${email.id}`, hasAttachment: this.files(email).length > 0,
      preview: (email.text ?? email.html ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200),
      // As in JMAP, a mail with one kind of body has that part in both lists.
      textBody: [email.text !== undefined ? text : html], htmlBody: [email.html !== undefined ? html : text],
      bodyValues: args.fetchTextBodyValues || args.fetchHTMLBodyValues || args.fetchAllBodyValues ? {
        ...(email.text !== undefined && { text: { value: email.text } }), ...(email.html !== undefined && { html: { value: email.html } }),
      } : {},
      ...email.parts,
    };
    return Object.fromEntries(["id", ...(args.properties ?? Object.keys(full))].map((key) => [key, structuredClone(full[key] ?? null)]));
  }

  private setEmails(args: Json): Json {
    const result: Json = { created: {}, updated: {}, destroyed: [], notCreated: {}, notUpdated: {}, notDestroyed: {} };
    for (const [key, input] of Object.entries<Json>(args.create ?? {})) {
      try {
        const id = `${input.keywords?.$draft ? "D" : "M"}${++this.counter}`;
        const body = (list: Json[] | undefined, type: string) => {
          for (const part of list ?? []) if (part.type !== type) throw new Error(`${part.type} in the ${type} body`);
          return list?.length ? list.map((part) => input.bodyValues[part.partId].value).join("\n") : undefined;
        };
        for (const list of [input.from, input.to, input.cc, input.bcc]) {
          for (const { email } of list ?? []) if (!/^[^\s<>@]+@[^\s<>@]+$/.test(email)) throw new Error(`invalid address ${email}`);
        }
        const parent = [...this.emails.values()].find((email) => input.inReplyTo?.includes(email.messageId?.[0] as string));
        this.emails.set(id, {
          id, threadId: parent?.threadId ?? `T-${id}`, mailboxIds: input.mailboxIds, keywords: input.keywords ?? {},
          from: input.from, to: input.to, cc: input.cc, bcc: input.bcc, replyTo: input.replyTo ?? null, subject: input.subject,
          inReplyTo: input.inReplyTo ?? null, references: input.references ?? null, messageId: [`${id.toLowerCase()}@mail.example.com`],
          receivedAt: new Date().toISOString().replace(/\.\d+/, ""),
          text: body(input.textBody, "text/plain"), html: body(input.htmlBody, "text/html"),
          attachments: (input.attachments ?? []).map((part: Json) => ({ ...this.part(part.blobId, part.name), ...part })),
        } as Email);
        this.made.set(key, id);
        result.created[key] = { id };
      } catch (error) {
        result.notCreated[key] = { type: "invalidProperties", description: String(error) };
      }
    }
    for (const [id, patch] of Object.entries<Json>(args.update ?? {})) {
      const email = this.emails.get(id);
      const boxes = Object.keys(patch.mailboxIds ?? {});
      if (!email || boxes.some((box) => !MAILBOXES.some(([known]) => known === box))) {
        result.notUpdated[id] = { type: email ? "invalidProperties" : "notFound" };
        continue;
      }
      for (const [path, value] of Object.entries(patch)) {
        if (path === "mailboxIds") email.mailboxIds = { ...value };
        else if (path.startsWith("keywords/")) {
          if (value) email.keywords[path.slice(9)] = true;
          else delete email.keywords[path.slice(9)];
        } else throw new Error(`Email/set cannot change ${path}`);
      }
      result.updated[id] = null;
    }
    for (const id of args.destroy ?? []) {
      if (this.emails.delete(id)) result.destroyed.push(id);
      else result.notDestroyed[id] = { type: "notFound" };
    }
    this.changed();
    return result;
  }
}

function pick(list: Json[], ids?: string[] | null): Json {
  if (!ids) return { list };
  return { list: ids.flatMap((id) => list.find((item) => item.id === id) ?? []), notFound: ids.filter((id) => !list.some((item) => item.id === id)) };
}
