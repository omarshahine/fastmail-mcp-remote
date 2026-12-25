/**
 * Many drafts from combinations of body, quote, own text, media and faults. The
 * expected result of each one is not listed. These rules must hold for all: nothing
 * changed, or only the user's own old text is gone, and the answer is true.
 *
 * Each word that starts with OWN is in the user's own text, each word that starts
 * with QUOTED is in the quoted or forwarded message.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: vi.fn(), normalizeCode: (code: string) => code }));

import { _resetCache } from "../src/permissions";
import { FakeFastmail, PDF, serverQuote } from "./helpers/fake-fastmail";
import { callTool, connect, makeWorker } from "./helpers/worker";

process.env.TZ = "UTC";

beforeEach(() => { _resetCache(); vi.spyOn(console, "log").mockImplementation(() => {}); });

const FILE = { filename: "new.pdf", mimeType: "application/pdf", content: Buffer.from(PDF).toString("base64") };
const LOGO = { partId: "p", blobId: "B-logo", type: "image/png", name: "photo.png", size: 4, disposition: "inline", cid: null };

const BODIES = ["both", "plain", "html"] as const;
const BASES = ["none", "reply", "forward"] as const;
const LEVELS = [0, 1, 2];
/** [plain text, HTML, normal]. A normal text must not make the tool refuse. "note": only above a quote. */
const OWN: Record<string, [string, string, boolean | "note"]> = {
  simple: ["OWN1 text\nOWN2 a < b & c", "<p>OWN1 text<br>OWN2 a &lt; b &amp; c</p>", true],
  "words like a heading": ["OWN1 On Monday Kim wrote to me.\nOWN2 I forwarded message 7.", "<p>OWN1 On Monday Kim wrote to me.</p><p>OWN2 I forwarded message 7.</p>", true],
  "pasted attribution": ["OWN1\n\nOn Jan 1, 2026, at 1:00 PM, OWN2 <a@example.com> wrote:\n\nOWN3", "<p>OWN1</p><p>On Jan 1, 2026, at 1:00 PM, OWN2 &lt;a@example.com&gt; wrote:</p><p>OWN3</p>", false],
  "pasted quote": ["OWN1\n\nOn Jan 1, 2026, at 1:00 PM, OWN2 <a@example.com> wrote:\n\n> OWN3\n\nOWN4", "<p>OWN1</p><p>On Jan 1, 2026, at 1:00 PM, OWN2 &lt;a@example.com&gt; wrote:</p><blockquote>OWN3</blockquote><p>OWN4</p>", false],
  "pasted forward": ["OWN1\n\n---------- Forwarded message ----------\nFrom: OWN2\n\nOWN3", "<p>OWN1</p><div>---------- Forwarded message ----------<br>\n<b>From:</b> OWN2<br>\n</div><br><div>OWN3</div>", false],
  "copied forward heading in the text": ["OWN1\n\n---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\n\nOWN2", "<p>OWN1</p><p>OWN2</p>", false],
  "colon and list": ["OWN1:\n- OWN2", "<p>OWN1:</p><ul><li>OWN2</li></ul>", "note"],
  "colon and address": ["OWN1:\n\nOWN2 Street 1\n10115 Berlin", "<p>OWN1:</p><p>OWN2 Street 1<br>10115 Berlin</p>", "note"],
  "signature": ["OWN1\n\nOWN2\nPhone: 555 0100\nEmail: a@example.com", "<p>OWN1</p><div>OWN2<br>Phone: 555 0100<br>Email: a@example.com</div>", "note"],
  "own quote only in the HTML": ["OWN1\nOWN2", "<p>OWN1</p><blockquote>OWN2</blockquote>", false],
  "own quote lines": ["OWN1\n> OWN2\nOWN3", "<p>OWN1</p><blockquote>OWN2</blockquote><p>OWN3</p>", false],
};
/** Drafts from other programs, in languages that the server does not know. Only for drafts without another quote. */
const FOREIGN: Record<string, [string, string, boolean]> = {
  "foreign heading": ["OWN1\n\nVideresendt melding fra Sam:\n\nQUOTED1", "<p>OWN1</p><p>Videresendt melding fra Sam:</p><p>QUOTED1</p>", false],
  "foreign dashes": ["OWN1\n\n----- V\u00e4litetty viesti -----\nQUOTED1", "<p>OWN1</p><p>----- V\u00e4litetty viesti -----<br>QUOTED1</p>", false],
  "foreign headers": ["OWN1\n\nOdes\u00edlatel: Sam <sam@example.com>\nP\u0159edm\u011bt: Plan\n\nQUOTED1", "<p>OWN1</p><p><b>Odes\u00edlatel:</b> Sam &lt;sam@example.com&gt;<br><b>P\u0159edm\u011bt:</b> Plan</p><p>QUOTED1</p>", false],
};
const FAULTS = ["CRLF", "mixed line ends", "", "truncated", "missing", "reply header gone", "other attribution", "quote gone from the text", "quote gone from the HTML", "picture without cid", "second text"] as const;
const INPUTS: Record<string, Record<string, unknown>> = {
  text: { body: "New" },
  Markdown: { body: "New", markdownBody: "**New**" },
  file: { attachments: [FILE] },
  "no quote": { body: "New", excludeQuote: true },
  "other source": { body: "New", replyToEmailId: "M105" },
  "same sender and minute": { body: "New", replyToEmailId: "M110" },
};

const words = (value = "", kind: "OWN" | "QUOTED") => [...new Set(value.match(new RegExp(`${kind}\\d+`, "g")) ?? [])].sort();

/** An email with quotes of its own, `level` deep. */
function thread(level: number): { text: string; html: string } {
  const inner = level === 0 ? { text: "", html: "" }
    : ((quoted) => serverQuote(`On Jan ${level}, 2026, at 1:00 PM, Kim <kim@example.com> wrote:`, quoted.text, quoted.html))(thread(level - 1));
  return { text: `QUOTED${level} text\n${inner.text}`, html: `<p>QUOTED${level} text</p>${inner.html}` };
}

describe("update_draft, generated drafts", () => {
  for (const base of BASES) for (const body of BODIES) it(`${base}, ${body}`, async () => {
    const fastmail = new FakeFastmail();
    // Only one other email: each draft is compared with the complete mailbox.
    for (const id of [...fastmail.emails.keys()]) if (!["M101", "M105"].includes(id)) fastmail.emails.delete(id);
    fastmail.emails.set("M110", { ...structuredClone(fastmail.emails.get("M101")!), id: "M110", messageId: ["m110@mail.example.com"], text: "Other", html: "<p>Other</p>" });
    const worker = await makeWorker({ fastmail });
    const { access_token } = await connect(worker, ["write"]);
    const call = async (tool: string, args: Record<string, unknown>): Promise<string> => (await callTool(worker, access_token, tool, args)).content[0].text;
    const count = { changed: 0, refused: 0 };

    for (const level of base === "none" ? [0] : LEVELS) for (const sourceHtml of base === "none" ? [true] : [true, false])
    for (const [own, [ownText, ownHtml, normalOwn]] of Object.entries(base === "none" ? { ...OWN, ...FOREIGN } : OWN)) for (const fault of FAULTS) {
      const source = fastmail.emails.get("M101")!;
      const { text, html } = thread(level);
      Object.assign(source, { text, html: sourceHtml ? html : undefined });
      if (!sourceHtml) delete source.html;
      const made = base === "none" ? await call("create_draft", { to: ["kim@example.com"], subject: "x", textBody: ownText, htmlBody: ownHtml })
        : base === "reply" ? await call("reply_to_email", { emailId: "M101", body: ownText, htmlBody: ownHtml })
        : await call("forward_email", { emailId: "M101", to: ["kim@example.com"], body: ownText, htmlBody: ownHtml });
      const template = fastmail.emails.get(made.match(/draft ID: (\w+)/i)![1])!;
      fastmail.emails.delete(template.id);

      if (body === "plain") delete template.html;
      if (body === "html") delete template.text;
      const quoteAt = (value: string) => value.search(/\n\n(?:On (?!Jan 1,)|-{10} F(?![^]*\n-{10} F))|\n<br><br>\n/);
      if (fault === "reply header gone") Object.assign(template, { inReplyTo: null, references: null });
      if (fault === "other attribution" && template.html) template.html = template.html.replace(/Sam Lee &lt;/g, "Lee Sam &lt;");
      if (fault === "quote gone from the text" && template.text && base !== "none") template.text = template.text.slice(0, quoteAt(template.text));
      if (fault === "quote gone from the HTML" && template.html && base !== "none") template.html = template.html.slice(0, quoteAt(template.html));
      if (fault === "CRLF" || fault === "mixed line ends") for (const key of ["text", "html"] as const) {
        let n = 0;
        if (template[key]) template[key] = template[key]!.replace(/\n/g, () => (fault === "CRLF" || n++ % 2 ? "\r\n" : "\n"));
      }
      const list = (first: string | undefined, other: string | undefined) => (first !== undefined ? [first] : [other!]).map((id) => ({ partId: id, type: id === "text" ? "text/plain" : "text/html" }));
      const lists = { textBody: list(template.text && "text", "html"), htmlBody: list(template.html && "html", "text") } as Record<string, any[]>;
      const values: Record<string, any> = { text: { value: template.text }, html: { value: template.html } };
      const broken = template.html !== undefined ? "html" : "text";
      if (fault === "truncated") values[broken] = { value: values[broken].value.slice(0, 5), isTruncated: true };
      if (fault === "missing") delete values[broken];
      if (fault === "picture without cid") for (const key in lists) lists[key].push(LOGO);
      if (fault === "second text") {
        values.more = { value: "OWN9" };
        for (const key in lists) lists[key].push({ partId: "more", type: "text/plain" });
      }
      if (fault) template.parts = { ...lists, bodyValues: values, attachments: template.attachments };

      for (const [input, args] of Object.entries(INPUTS)) {
        const name = JSON.stringify({ level, sourceHtml, own, fault, input });
        const old = structuredClone({ ...template, id: "D-old" });
        fastmail.emails.set("D-old", old);
        const before = structuredClone([...fastmail.emails]);
        const answer = await call("update_draft", { draftId: "D-old", ...args });
        const newId = answer.match(/New draft ID: (\w+)/)?.[1];

        if (!newId) {
          count.refused++;
          expect(answer, name).toContain("Draft D-old was not changed");
          expect([...fastmail.emails], name).toEqual(before);
          // Normal drafts with a quote of this server are not refused. A quote needs its plain text.
          const known = base === "none" || (body !== "html" && !(body === "plain" && base === "forward" && level > 0));
          const normal = known && (normalOwn === true || (normalOwn === "note" && base !== "none")) && ["", "reply header gone", "CRLF", "mixed line ends"].includes(fault) && !("replyToEmailId" in args && base !== "none");
          expect(normal, `${name} ${answer}`).toBe(false);
          fastmail.emails.delete("D-old");
          continue;
        }
        count.changed++;
        // Another email is never taken as the source of the quote that is there.
        if ("replyToEmailId" in args) expect((old as Record<string, unknown>).inReplyTo ?? [], name).toEqual([]);
        const draft = fastmail.emails.get(newId)!;
        fastmail.emails.delete(newId);
        expect([...fastmail.emails], name).toEqual(before.filter(([id]) => id !== "D-old"));
        expect(["truncated", "missing"].includes(fault), name).toBe(false);
        const files = [...old.attachments, ...(fault === "picture without cid" ? [LOGO] : [])].map((part) => part.blobId);
        expect(draft.attachments.slice(0, files.length).map((part) => part.blobId), name).toEqual(files);
        for (const field of ["to", "cc", "bcc", "from", "subject", "inReplyTo", "references"]) expect((draft as Record<string, unknown>)[field], name).toEqual((old as Record<string, unknown>)[field]);

        if (input === "file") {
          expect([draft.text, draft.html], name).toEqual([old.text, old.html]);
          expect(["picture without cid", "second text"].includes(fault), name).toBe(false);
          expect(answer, name).toContain("The text and the HTML of the message are the same as before");
          continue;
        }
        expect(draft.text!.startsWith("New"), name).toBe(true);
        expect(draft.html, name).toContain("New");
        const oldQuoted = words(`${old.text}${old.html}`, "QUOTED");
        const kept = [words(draft.text, "QUOTED"), words(draft.html, "QUOTED")];
        const preserved = /preserved beneath/.test(answer);
        // A quote in the form of this server that the user pasted into a draft without another
        // quote is the quote of that draft. Nothing of it goes, and the answer says that it is kept.
        const pasted = preserved && oldQuoted.length === 0 && ["pasted quote", "pasted forward", "copied forward heading in the text"].includes(own);
        if (pasted) {
          expect(words(draft.text, "OWN"), name).toEqual(words(old.text, "OWN").slice(1));
          expect(words(draft.html, "OWN"), name).toEqual(words(old.text, "OWN").slice(1));
          expect(old.text!.endsWith(draft.text!.slice(3)), name).toBe(true);
          continue;
        }
        // All of the old text is in the new draft or in the answer.
        const shown = answer.slice(answer.indexOf("Old text that was replaced"));
        for (const kind of ["OWN", "QUOTED"] as const) {
          expect(words(`${shown}${draft.text}${draft.html}`, kind), name).toEqual(words(Object.values(values).map((part) => part.value).join(), kind));
        }
        // Another quote above the kept one is never replaced.
        if (preserved && base !== "none") expect(body === "plain" && own === "own quote only in the HTML" ? "" : own, name).not.toMatch(/pasted|copied|own quote/);
        // No text that the caller replaced is still there.
        expect(words(`${draft.text}${draft.html}`, "OWN"), name).toEqual([]);
        if (preserved) {
          expect(oldQuoted.length, name).toBeGreaterThan(0);
          expect(kept, name).toEqual([oldQuoted, oldQuoted]);
          expect(old.text!.endsWith(draft.text!.slice(3)), name).toBe(true);
          if (old.html) expect(old.html.endsWith(draft.html!.slice(draft.html!.search(/\r?\n<br><br>\r?\n/))), name).toBe(true);
        } else {
          expect(kept, name).toEqual([[], []]);
          expect(answer, name).toContain("The complete old text was replaced");
          // Only the caller can let a quote go.
          if (input !== "no quote") expect(oldQuoted, name).toEqual([]);
        }
      }
    }
    expect(count.changed).toBeGreaterThan(50);
    expect(count.refused).toBeGreaterThan(30);
    console.info(`${base}, ${body}: ${JSON.stringify(count)}`);
  }, 60_000);
});
