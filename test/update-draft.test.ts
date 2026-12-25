/**
 * `update_draft` replaces a draft and deletes the old one. For each state of a
 * draft and each input, it either changes nothing and says so, or it keeps all
 * that the user did not ask to change, and warns about the rest.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: class { execute = execute; }, normalizeCode: (code: string) => code }));

import { _resetCache } from "../src/permissions";
import { FakeFastmail, PDF, serverQuote } from "./helpers/fake-fastmail";
import { callTool, connect, makeWorker, readRpc, rpc } from "./helpers/worker";

// As in Cloudflare Workers.
process.env.TZ = "UTC";

beforeEach(() => { _resetCache(); vi.spyOn(console, "log").mockImplementation(() => {}); });

const FILE = { filename: "new.pdf", mimeType: "application/pdf", content: Buffer.from(PDF).toString("base64") };

type Call = (tool: string, args: Record<string, unknown>) => Promise<string>;

const LOGO = { partId: "p", blobId: "B-logo", type: "image/png", name: "photo.png", size: 4, disposition: "inline", cid: null };
const draftId = (answer: string) => answer.match(/Draft ID: (\w+)/i)![1];
/** The body of a draft as JMAP lists. */
const partsOf = ({ text, html }: { text?: string; html?: string }, change: Record<string, unknown> = {}) => ({
  bodyValues: { ...(text !== undefined && { text: { value: text } }), ...(html !== undefined && { html: { value: html } }), ...change },
});

/** CRLF, and CRLF or LF from line to line. */
const crlf = (text = "") => text.replace(/\n/g, "\r\n");
const mixedEnds = (text = "") => { let n = 0; return text.replace(/\n/g, () => (n++ % 3 === 1 ? "\n" : "\r\n")); };
/** A draft with only plain text, and other line ends. */
const plainOnly = (state: string, ends: (text?: string) => string) => async (fastmail: FakeFastmail, call: Call) => {
  const id = await STATES[state](fastmail, call);
  const draft = fastmail.emails.get(id)!;
  draft.text = ends(draft.text);
  delete draft.html;
  return id;
};
/** The heading of the forward itself, copied into the user's own text. */
const copiedHeading = (inHtml: boolean) => async (fastmail: FakeFastmail, call: Call) => {
  const id = await STATES["forward with files"](fastmail, call);
  const draft = fastmail.emails.get(id)!;
  const heading = draft.text!.match(/\n\n-{10} Forwarded message -{10}\n[^]*?\n\n/)![0];
  draft.text = draft.text!.replace("Old note", `Old note${heading}More of the old note`);
  if (inHtml) draft.html = draft.html!.replace("Old note", `Old note${heading.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")}More of the old note`);
  return id;
};

/** Each state gives the ID of the draft. */
const STATES: Record<string, (fastmail: FakeFastmail, call: Call) => string | Promise<string>> = {
  "plain text": () => "D202",
  "simple HTML": () => "D203",
  "colors and fonts": () => "D204",
  "empty": (fastmail) => { Object.assign(fastmail.emails.get("D202")!, { text: undefined, html: undefined, parts: { textBody: [], htmlBody: [], bodyValues: {} } }); return "D202"; },
  "reply": () => "D201",
  "reply, source deleted": (fastmail) => { fastmail.emails.delete("M101"); return "D201"; },
  "reply, quote shortened": () => "D205",
  "reply, quote changed": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.text = draft.text!.replace("> Does Tuesday", "> [private]\n\nMy answer in between: yes.\n\n> Does Tuesday");
    draft.html = draft.html!.replace("<p>Does", "<p>[private]</p><p>My answer in between: yes.</p><p>Does");
    return "D201";
  },
  "reply, quote removed": (fastmail) => {
    Object.assign(fastmail.emails.get("D201")!, { text: "Hi Sam,\n\nTuesday is good.", html: "<div>Hi Sam,</div><div>Tuesday is good.</div>" });
    return "D201";
  },
  "reply, plain text only": (fastmail) => { delete fastmail.emails.get("D201")!.html; return "D201"; },
  "reply without In-Reply-To": (fastmail) => { Object.assign(fastmail.emails.get("D201")!, { inReplyTo: null, references: null }); return "D201"; },
  "reply saved by Fastmail": () => "D206",
  "reply, quote only in one body": (fastmail) => { fastmail.emails.get("D201")!.text = "Hi Sam,\n\nTuesday is good."; return "D201"; },
  "forward with files": async (_fastmail, call) =>
    (await call("forward_email", { emailId: "M102", to: ["kim@example.com"], body: "Old note" })).match(/Draft ID: (\w+)/)![1],
  "forward, plain text only": async (fastmail, call) => {
    const id = (await call("forward_email", { emailId: "M105", to: ["kim@example.com"], body: "Old note" })).match(/Draft ID: (\w+)/)![1];
    delete fastmail.emails.get(id)!.html;
    return id;
  },
  "forward made in Fastmail": (fastmail) => {
    Object.assign(fastmail.emails.get("D202")!, { text: "See below.\n\n----- Original message -----\nFrom: Sam Lee\n\nThe plan." });
    return "D202";
  },
  "made in Fastmail, picture and file": () => "D207",
  "two texts around a picture": (fastmail) => {
    const picture = { partId: "p", blobId: "B-logo", type: "image/png", name: "photo.png", size: 4, disposition: "inline", cid: null };
    const text = (partId: string) => ({ partId, type: "text/plain" });
    fastmail.emails.get("D202")!.parts = {
      textBody: [text("a"), picture, text("b")], htmlBody: [text("a"), picture, text("b")], attachments: [],
      bodyValues: { a: { value: "Before" }, b: { value: "After" } },
    };
    return "D202";
  },
  "reply, text cut before the quote": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    delete draft.html;
    draft.parts = partsOf(draft, { text: { value: "Hi Sam,", isTruncated: true } });
    return "D201";
  },
  "reply, HTML cut before the quote": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.parts = partsOf(draft, { html: { value: "<div><p>Hi Sam,", isTruncated: true } });
    return "D201";
  },
  "reply, text value missing": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    delete draft.html;
    draft.parts = { bodyValues: {} };
    return "D201";
  },
  "reply, other attribution in the HTML": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.html = draft.html!.replace("Sam Lee &lt;sam@", "Kim Park &lt;kim@");
    return "D201";
  },
  "reply, note with a pasted quote line": async (_fastmail, call) => draftId(await call("reply_to_email", {
    emailId: "M101", body: "Old note\n\nOn Jan 1, 2026, at 1:00 PM, Kim Park <kim@example.com> wrote:\n\n> Pasted text\n\nMore of the old note",
    htmlBody: "<p>Old note</p><p>On Jan 1, 2026, at 1:00 PM, Kim Park &lt;kim@example.com&gt; wrote:</p><p>&gt; Pasted text</p><p>More of the old note</p>",
  })),
  "reply, two quotes of this server": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    const other = serverQuote("On Jan 1, 2026, at 1:00 PM, Kim Park <kim@example.com> wrote:", "Pasted text", "<p>Pasted text</p>");
    draft.text = `Old note${other.text}${draft.text!.slice(draft.text!.indexOf("\n\nOn "))}`;
    draft.html = `<div>Old note</div>${other.html}${htmlQuoteOf(draft.html)}`;
    return "D201";
  },
  "reply in a long thread": async (fastmail, call) => {
    const first = serverQuote("On Jan 1, 2026, at 1:00 PM, Kim Park <kim@example.com> wrote:", "First", "<p>First</p>");
    const second = serverQuote("On Jan 2, 2026, at 1:00 PM, Alex Doe <alex@example.com> wrote:", `Second${first.text}`, `<p>Second</p>${first.html}`);
    Object.assign(fastmail.emails.get("M101")!, { text: `Tuesday at 3 pm${second.text}`, html: `<p>Tuesday at 3 pm</p>${second.html}` });
    return draftId(await call("reply_to_email", { emailId: "M101", body: "Old note" }));
  },
  "forward of a forward": async (fastmail, call) => {
    const id = draftId(await call("forward_email", { emailId: "M105", to: ["kim@example.com"], body: "Inner note" }));
    const inner = fastmail.emails.get(id)!;
    fastmail.emails.delete(id);
    fastmail.emails.set("M106", { ...inner, id: "M106", keywords: {}, mailboxIds: { "P-inbox": true }, messageId: ["m106@mail.example.com"], attachments: [] });
    return draftId(await call("forward_email", { emailId: "M106", to: ["kim@example.com"], body: "Old note" }));
  },
  "reply with a localized heading": (fastmail) => {
    Object.assign(fastmail.emails.get("D201")!, { text: "Hallo Sam,\n\nAm 03.03.2026 um 10:15 schrieb Sam Lee:\n\nPasst Dienstag?", html: "<div>Hallo Sam,</div><div>Am 03.03.2026 um 10:15 schrieb Sam Lee:</div><div>Passt Dienstag?</div>" });
    return "D201";
  },
  "localized heading, no reply header": (fastmail) => {
    fastmail.emails.get("D202")!.text = "Hallo Kim,\n\nWeitergeleitete Nachricht von Sam Lee:\n\nPasst Dienstag?";
    return "D202";
  },
  "unknown language, header lines": (fastmail) => {
    Object.assign(fastmail.emails.get("D202")!, { text: "Hei Kim\n\nL\u00e4hett\u00e4j\u00e4: Sam Lee <sam@example.com>\nAihe: Plan\n\nTuesday?", html: "<div>Hei Kim</div><hr><div><b>L\u00e4hett\u00e4j\u00e4:</b> Sam Lee &lt;sam@example.com&gt;<br><b>Aihe:</b> Plan</div><div>Tuesday?</div>" });
    return "D202";
  },
  "unknown language, line of dashes": (fastmail) => {
    fastmail.emails.get("D202")!.text = "Hei Kim\n\n-------- V\u00e4litetty viesti --------\nTuesday?";
    return "D202";
  },
  "forward subject, no heading": (fastmail) => {
    Object.assign(fastmail.emails.get("D202")!, { subject: "WG: Plan", text: "Hallo Kim\n\nPasst Dienstag?" });
    return "D202";
  },
  "reply, M101 has the same sender and minute as the source": (fastmail) => {
    fastmail.emails.set("M110", { ...structuredClone(fastmail.emails.get("M101")!), id: "M110", messageId: ["m110@mail.example.com"], text: "Other text" });
    fastmail.emails.get("D201")!.inReplyTo = ["m110@mail.example.com"];
    return "D201";
  },
  "reply, M101 without a Message-ID": (fastmail) => { Object.assign(fastmail.emails.get("M101")!, { messageId: null }); return "D201"; },
  "reply, plain text only, CRLF": plainOnly("reply", crlf),
  "reply, plain text only, mixed line ends": plainOnly("reply", mixedEnds),
  "forward, plain text only, CRLF": plainOnly("forward with files", crlf),
  "forward, plain text only, mixed line ends": plainOnly("forward with files", mixedEnds),
  "forward, its heading copied into the text": copiedHeading(false),
  "forward, its heading copied into both bodies": copiedHeading(true),
  "unknown heading, then a list": (fastmail) => {
    fastmail.emails.get("D202")!.text = "Bonjour Kim\n\nD\u00e9but du message transf\u00e9r\u00e9 :\n\n- Bring the keys\n- Call Sam";
    return "D202";
  },
  "reply, another quote with > above the quote": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.text = draft.text!.replace("Tuesday is good.", "Kim says:\n\n> The room is free.\n\nTuesday is good.");
    draft.html = draft.html!.replace("<p><strong>Tuesday", "<blockquote>The room is free.</blockquote><p><strong>Tuesday");
    return "D201";
  },
  "reply, blockquote above the quote only in the HTML": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.html = draft.html!.replace("<p><strong>Tuesday", "<blockquote>The room is free.</blockquote><p><strong>Tuesday");
    return "D201";
  },
  "reply, foreign heading above the quote only in the text": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.text = draft.text!.replace("Tuesday is good.", "Weitergeleitete Nachricht:\n\nThe room is free.");
    return "D201";
  },
  "forward, foreign header lines in the note": async (fastmail, call) => {
    const id = await STATES["forward with files"](fastmail, call);
    const draft = fastmail.emails.get(id)!;
    draft.text = draft.text!.replace("Old note", "Old note\n\nVon: Kim <kim@example.com>\nBetreff: Raum\n\nThe room is free.");
    draft.html = draft.html!.replace("Old note", "Old note\n\nVon: Kim &lt;kim@example.com&gt;\nBetreff: Raum\n\nThe room is free.");
    return id;
  },
  "reply, plain text only, > above the quote": async (fastmail, call) => {
    const id = await STATES["reply, plain text only"](fastmail, call);
    const draft = fastmail.emails.get(id)!;
    draft.text = draft.text!.replace("Tuesday is good.", "> The room is free.\n\nTuesday is good.");
    return id;
  },
  "reply, list after a colon in the note": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.text = draft.text!.replace("Tuesday is good.", "Please bring:\n- the plan\n- the keys");
    draft.html = draft.html!.replace("<p><strong>Tuesday", "<p>Please bring:</p><ul><li>the plan</li><li>the keys</li></ul><p><strong>Tuesday");
    return "D201";
  },
  "reply, plain text only, address after a colon": async (fastmail, call) => {
    const id = await STATES["reply, plain text only"](fastmail, call);
    const draft = fastmail.emails.get(id)!;
    draft.text = draft.text!.replace("Tuesday is good.", "My address:\nExample Street 1\n10115 Berlin");
    return id;
  },
  "forward, signature with Phone and Email": async (_fastmail, call) => draftId(await call("forward_email", {
    emailId: "M102", to: ["kim@example.com"], body: "Old note\n\nAlex Doe\nPhone: 555 0100\nEmail: alex@example.com",
  })),
  "text and picture without cid": (fastmail) => {
    const text = { partId: "text", type: "text/plain" };
    fastmail.emails.get("D202")!.parts = { textBody: [LOGO, text], htmlBody: [LOGO, text], attachments: [] };
    return "D202";
  },
  "HTML and picture without cid": (fastmail) => {
    fastmail.emails.get("D203")!.parts = { textBody: [{ partId: "text", type: "text/plain" }, LOGO], htmlBody: [{ partId: "html", type: "text/html" }, LOGO], attachments: [] };
    return "D203";
  },
  "picture without a place, only linked": (fastmail) => {
    const draft = fastmail.emails.get("D203")!;
    draft.html += '<p><a href="cid:photo">photo</a></p>';
    const photo = { ...LOGO, cid: "photo" };
    draft.parts = { textBody: [{ partId: "text", type: "text/plain" }, photo], htmlBody: [{ partId: "html", type: "text/html" }, photo], attachments: [] };
    return "D203";
  },
  "special characters in the sender name": async (fastmail, call) => {
    fastmail.emails.get("M101")!.from = [{ name: 'Sam "R&D" <Lee> O\'Neil &amp; Co', email: "sam@example.com" }];
    return draftId(await call("reply_to_email", { emailId: "M101", body: "Old note" }));
  },
  "special characters, before this change": async (fastmail, call) => {
    const id = await STATES["special characters in the sender name"](fastmail, call);
    const draft = fastmail.emails.get(id)!;
    draft.html = draft.html!.replace(/(<div style="color: #666;">On .*?, at .*?, ).*(<\/div>)/, '$1Sam "R&D" <Lee> O\'Neil &amp; Co &lt;sam@example.com&gt; wrote:$2');
    expect(draft.html).toContain('"R&D" <Lee>');
    return id;
  },
  "forward, special characters": async (fastmail, call) => {
    Object.assign(fastmail.emails.get("M105")!, { from: [{ name: 'Sam <Lee> & "Co"', email: "sam@example.com" }], subject: "Plan <b>1</b> & 2" });
    return draftId(await call("forward_email", { emailId: "M105", to: ["kim@example.com"], body: "Old note" }));
  },
  "reply, wrapper written in another way": (fastmail) => {
    const draft = fastmail.emails.get("D201")!;
    draft.html = `<!DOCTYPE html><html><head><title>x</title></head><body class="b">${draft.html!
      .replace('<div style="color: #666;">', "<div  id='a' style='color:rgb(102, 102, 102)'>\r\n")
      .replace(/<blockquote type="cite" (style="[^"]*")>/, "<BLOCKQUOTE $1 type=cite>").replace("</blockquote>", "</BLOCKQUOTE>")}</body></html>`;
    draft.text = draft.text!.replace(/\n/g, "\r\n");
    return "D201";
  },
};

const INPUTS: Record<string, Record<string, unknown>> = {
  "text": { body: "New text" },
  "Markdown": { body: "New text", markdownBody: "New **text**" },
  "file": { attachments: [FILE] },
  "text and file": { body: "New text", attachments: [FILE] },
  "no quote": { body: "New text", excludeQuote: true },
  "source ID": { body: "New text", replyToEmailId: "M105" },
  "M101 as source": { body: "New text", replyToEmailId: "M101" },
};

/**
 * What must happen. `keep`: the quote stays as it was. `all`: the text is the
 * complete message. `same`: the old message stays. `add`: the complete source is
 * quoted. `drop`: the old text goes with any quote, because the caller asked for it.
 * `refuse`: nothing changes. After a colon: the warnings, `f` formatting, `s` styles,
 * `p` pictures of the text, `m` media that stood outside the HTML.
 */
const TABLE: Record<string, string[]> = {
  //                                        text       Markdown   file       text+file  no quote   source ID  M101
  "plain text":                              ["all",     "all",     "same",    "all",     "all",     "add",     "add"],
  "simple HTML":                             ["all:f",   "all",     "same",    "all:f",   "all:f",   "add:f",   "add:f"],
  "colors and fonts":                        ["all:f",   "all:s",   "same",    "all:f",   "all:f",   "add:f",   "add:f"],
  "empty":                                   ["all",     "all",     "same",    "all",     "all",     "add",     "add"],
  "reply":                                   ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "keep:f"],
  "reply, source deleted":                   ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "refuse"],
  "reply, quote shortened":                  ["keep",    "keep",    "same",    "keep",    "drop",    "keep",    "refuse"],
  "reply, quote changed":                    ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "keep:f"],
  "reply, quote removed":                    ["refuse",  "refuse",  "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "reply, plain text only":                  ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "reply without In-Reply-To":               ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "refuse"],
  "reply saved by Fastmail":                 ["refuse",  "refuse",  "same",    "refuse",  "drop:f",  "refuse",  "refuse"],
  "reply, quote only in one body":           ["refuse",  "refuse",  "same",    "refuse",  "drop:f",  "refuse",  "refuse"],
  "forward with files":                      ["keep",    "keep",    "same",    "keep",    "drop:p",  "refuse",  "refuse"],
  "forward, plain text only":                ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "refuse"],
  "forward made in Fastmail":                ["refuse",  "refuse",  "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "made in Fastmail, picture and file":      ["all:fp",  "all:sp",  "same",    "all:fp",  "all:fp",  "add:fp",  "add:fp"],
  "two texts around a picture":              ["refuse",  "refuse",  "refuse",  "refuse",  "drop:m",  "refuse",  "refuse"],
  "reply, text cut before the quote":        ["refuse",  "refuse",  "refuse",  "refuse",  "refuse",  "refuse",  "refuse"],
  "reply, HTML cut before the quote":        ["refuse",  "refuse",  "refuse",  "refuse",  "refuse",  "refuse",  "refuse"],
  "reply, text value missing":               ["refuse",  "refuse",  "refuse",  "refuse",  "refuse",  "refuse",  "refuse"],
  "reply, other attribution in the HTML":    ["refuse",  "refuse",  "same",    "refuse",  "drop:f",  "refuse",  "refuse"],
  "reply, note with a pasted quote line":    ["refuse",  "refuse",  "same",    "refuse",  "drop:f",  "refuse",  "refuse"],
  "reply, two quotes of this server":        ["refuse",  "refuse",  "same",    "refuse",  "drop:f",  "refuse",  "refuse"],
  "reply in a long thread":                  ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "forward of a forward":                    ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "refuse"],
  "reply with a localized heading":          ["refuse",  "refuse",  "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "localized heading, no reply header":      ["refuse",  "refuse",  "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "unknown language, header lines":          ["refuse",  "refuse",  "same",    "refuse",  "drop:f",  "refuse",  "refuse"],
  "unknown language, line of dashes":        ["refuse",  "refuse",  "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "forward subject, no heading":             ["refuse",  "refuse",  "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "reply, M101 has the same sender and minute as the source": ["keep:f", "keep", "same", "keep:f", "drop:f", "refuse", "refuse"],
  "reply, M101 without a Message-ID":        ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "refuse"],
  "reply, plain text only, CRLF":            ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "reply, plain text only, mixed line ends": ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "forward, plain text only, CRLF":          ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "refuse"],
  "forward, plain text only, mixed line ends": ["keep",  "keep",    "same",    "keep",    "drop",    "refuse",  "refuse"],
  "forward, its heading copied into the text": ["refuse", "refuse", "same",    "refuse",  "drop:fp",  "refuse",  "refuse"],
  "forward, its heading copied into both bodies": ["refuse", "refuse", "same", "refuse",  "drop:fp",  "refuse",  "refuse"],
  "unknown heading, then a list":            ["refuse",  "refuse",  "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "reply, another quote with > above the quote": ["refuse", "refuse", "same",  "refuse",  "drop:f",  "refuse",  "refuse"],
  "reply, blockquote above the quote only in the HTML": ["refuse", "refuse", "same", "refuse", "drop:f", "refuse", "refuse"],
  "reply, foreign heading above the quote only in the text": ["refuse", "refuse", "same", "refuse", "drop:f", "refuse", "refuse"],
  "forward, foreign header lines in the note": ["refuse", "refuse", "same",    "refuse",  "drop:fp",  "refuse",  "refuse"],
  "reply, plain text only, > above the quote": ["refuse", "refuse", "same",    "refuse",  "drop",    "refuse",  "refuse"],
  "reply, list after a colon in the note":   ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "keep:f"],
  "reply, plain text only, address after a colon": ["keep", "keep", "same",    "keep",    "drop",    "refuse",  "keep"],
  "forward, signature with Phone and Email": ["keep",    "keep",    "same",    "keep",    "drop:p",  "refuse",  "refuse"],
  "text and picture without cid":            ["all:m",   "all:m",   "refuse",  "all:m",   "all:m",   "add:m",   "add:m"],
  "HTML and picture without cid":            ["all:fm",  "all:m",   "refuse",  "all:fm",  "all:fm",  "add:fm",  "add:fm"],
  "picture without a place, only linked":    ["all:fpm", "all:pm",  "refuse",  "all:fpm", "all:fpm", "add:fpm", "add:fpm"],
  "special characters in the sender name":   ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "special characters, before this change":  ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "forward, special characters":             ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "refuse"],
  "reply, wrapper written in another way":   ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "keep:f"],
};

async function start(state: (typeof STATES)[string], levels: ("write" | "send")[] = ["write"], disabled: string[] = []) {
  const fastmail = new FakeFastmail();
  const worker = await makeWorker({ fastmail, disabled });
  const { access_token } = await connect(worker, levels);
  const call: Call = async (tool, args) => {
    const result = await callTool(worker, access_token, tool, args);
    expect(result?.content?.[0]?.text, tool).toEqual(expect.any(String));
    return result.content[0].text;
  };
  const id = await state(fastmail, call);
  return { fastmail, call, id };
}

const everything = (fastmail: FakeFastmail) => structuredClone([...fastmail.emails]);
/** Text from the first line of a quote or forward to the end. */
const quoteOf = (text = "") => text.slice(text.search(/\r?\n\r?\n(On [^\n]* wrote:|-{10} Forwarded message)/));
function htmlQuoteOf(html = ""): string { return html.slice(html.search(/\n<br><br>\n<div/)); }
const WARNINGS: Record<string, string> = { f: "the old message had formatting", s: "styles of its own, such as colors or fonts. Markdown does not bring them back", p: "no longer in the text", m: "stood outside the text" };

describe("update_draft, for each state of the draft", () => {
  it("the table has each state", () => expect(Object.keys(TABLE)).toEqual(Object.keys(STATES)));

  for (const [state, row] of Object.entries(TABLE)) {
    it.each(Object.keys(INPUTS).map((input, i) => [input, row[i]]))(`${state} + %s: %s`, async (input, expected) => {
      const { fastmail, call, id } = await start(STATES[state]);
      const before = everything(fastmail);
      const old = structuredClone(fastmail.emails.get(id)!);
      const answer = await call("update_draft", { draftId: id, ...INPUTS[input] });
      const [what, warnings = ""] = expected.split(":");

      if (what === "refuse") {
        expect(answer).toContain(`Draft ${id} was not changed`);
        expect(answer).toContain("Fastmail");
        expect(everything(fastmail)).toEqual(before);
        return;
      }

      // One draft in place of the other, and nothing else moved.
      const newId = answer.match(/New draft ID: (\w+)/)![1];
      const draft = fastmail.emails.get(newId)!;
      expect(fastmail.emails.has(id)).toBe(false);
      expect(everything(fastmail).filter(([key]) => key !== newId)).toEqual(before.filter(([key]) => key !== id));
      for (const field of ["from", "to", "cc", "bcc", "replyTo", "subject", "inReplyTo", "references", "mailboxIds", "keywords"]) {
        expect(draft[field], field).toEqual(old[field]);
      }

      // All old files, and the new one.
      const files = old.parts?.textBody ? [{ blobId: "B-logo", disposition: "inline" }] : old.attachments;
      const blobs = (state === "empty" ? [] : files).map(({ blobId, disposition }) => ({ blobId, disposition }));
      expect(draft.attachments.slice(0, blobs.length)).toMatchObject(blobs);
      const added = draft.attachments.slice(blobs.length);
      expect(added.map((part) => part.name)).toEqual(INPUTS[input].attachments ? ["new.pdf"] : []);
      if (added.length) expect(fastmail.blobText(added[0].blobId)).toBe(PDF);

      const body = `${draft.text}\n${draft.html}`;
      if (what === "same") {
        expect([draft.text ?? "", draft.html]).toEqual([old.text ?? "", old.html]);
        expect(answer).toContain("The text and the HTML of the message are the same as before");
      } else {
        expect(draft.text!.startsWith("New text")).toBe(true);
        expect(draft.html).toContain(input === "Markdown" ? "New <strong>text</strong>" : "New text");
        expect(body).not.toMatch(/Old note|old note|Pasted text|is good/);
      }
      if (what === "keep") {
        expect(draft.text).toBe(`New text${quoteOf(old.text)}`);
        if (old.html) expect(htmlQuoteOf(draft.html)).toBe(htmlQuoteOf(old.html));
        else expect(draft.html).toMatch(/Tuesday at 3 pm|floor plan|invoice 4711 over/);
        if (state === "reply in a long thread") for (const text of ["First", "Second"]) expect([draft.text, draft.html]).toEqual([expect.stringContaining(text), expect.stringContaining(text)]);
      }
      expect(/preserved beneath/.test(answer)).toBe(what === "keep");
      if (what === "all") {
        expect(draft.text).toBe("New text");
        expect(answer).toMatch(/your text is now the complete message/i);
        expect(answer).toContain("The complete old text was replaced");
      }
      if (what === "drop") {
        expect(draft.text).toBe("New text");
        expect(answer).toContain("was removed, because excludeQuote is true");
      }
      if (what === "add") {
        const source = INPUTS[input].replyToEmailId;
        expect(draft.text).toContain(source === "M105" ? "> Here is the floor plan. The salary list is only for you." : "> Does Tuesday at 3 pm work for you?");
        expect(answer).toContain(`The complete text of email ${source} was added`);
      }
      for (const [key, text] of Object.entries(WARNINGS)) expect(answer.includes(text), text).toBe(warnings.includes(key));
    });
  }
});

describe("update_draft, private text and changes at the same time", () => {
  it("text that the user took out of the quote does not come back, also after more edits", async () => {
    const { fastmail, call } = await start(() => "D205");
    let id = "D205";
    for (const args of [{ body: "One" }, { body: "Two", markdownBody: "**Two**" }, { attachments: [FILE] }, { body: "Three", replyToEmailId: "M105" }]) {
      id = (await call("update_draft", { draftId: id, ...args })).match(/New draft ID: (\w+)/)![1];
      const draft = fastmail.emails.get(id)!;
      expect(`${draft.text}${draft.html}`).toContain("Here is the floor plan.");
      expect(`${draft.text}${draft.html}`).not.toContain("salary");
    }
  });

  it("a plain text draft can be edited again after the first edit", async () => {
    for (const state of ["reply, plain text only", "forward, plain text only"]) {
      const { fastmail, call, id } = await start(STATES[state]);
      const quote = quoteOf(fastmail.emails.get(id)!.text);
      const next = (await call("update_draft", { draftId: id, body: "One", markdownBody: "**One**" })).match(/New draft ID: (\w+)/)![1];
      const last = (await call("update_draft", { draftId: next, body: "Two" })).match(/New draft ID: (\w+)/)![1];
      expect(fastmail.emails.get(last)!.text).toBe(`Two${quote}`);
      expect(fastmail.emails.get(last)!.html!.match(/ wrote:|Forwarded message/g)).toHaveLength(1);
    }
  });

  it("a plain text quote gets the same HTML with each line end, and all of it", async () => {
    const REPLY = `<div style="white-space: pre-wrap;">One</div>
<br><br>
<div style="color: #666;">On Mar 3, 2026, at 10:15 AM, Sam Lee &lt;sam@example.com&gt; wrote:</div>
<blockquote type="cite" style="margin: 10px 0 0 0; padding: 0 0 0 10px; border-left: 2px solid #ccc;">
<pre style="white-space: pre-wrap; font-family: inherit;">&gt; Hi Alex,
&gt;${" "}
&gt; Does Tuesday at 3 pm work for you?
&gt;${" "}
&gt; Sam</pre>
</blockquote>`;
    const forward = (headers: string) => `<div style="white-space: pre-wrap;">One</div>
<br><br>
<div>---------- Forwarded message ----------<br>
${headers}
</div>
<br>
<div>
<div style="white-space: pre-wrap;">Hi Alex,

Does Tuesday at 3 pm work for you?

Sam</div>
</div>`;
    const heading = "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>";
    const from = "<b>From:</b> Sam Lee &lt;sam@example.com&gt;<br>";
    const message = "Hi Alex,\n\nDoes Tuesday at 3 pm work for you?\n\nSam";
    const cases: [string, string][] = [
      [`Old note\n\n${heading}\n\n${message}`, forward(from)],
      [`Old note\n\n${heading}\nSubject: Re: Plan\nTo: Alex Doe <alex@example.com>\n\n${message}`, forward(`${from}\n<b>Subject:</b> Re: Plan<br>\n<b>To:</b> Alex Doe &lt;alex@example.com&gt;<br>`)],
      [new FakeFastmail().emails.get("D201")!.text!, REPLY],
    ];
    for (const [old, html] of cases) for (const ends of [(value = "") => value, crlf, mixedEnds]) {
      const { fastmail, call, id } = await start((fake) => { fake.emails.get("D202")!.text = ends(old); return "D202"; });
      const draft = fastmail.emails.get(draftId(await call("update_draft", { draftId: id, body: "One" })))!;
      expect(draft.text).toBe(`One${ends(old).slice(ends(old).search(/\r?\n\r?\n(?:On |-{10})/))}`);
      expect(draft.html!.replace(/\r\n/g, "\n")).toBe(html);
    }
  });

  it("header values are text in the HTML quote, in a reply, a forward and a rebuilt quote", async () => {
    for (const state of ["special characters in the sender name", "forward, special characters"]) {
      const { fastmail, call, id } = await start(STATES[state]);
      const draft = fastmail.emails.get(id)!;
      const check = (html = "") => {
        const names = state.startsWith("forward") ? ["Sam &lt;Lee&gt; &amp; &quot;Co&quot;", "Plan &lt;b&gt;1&lt;/b&gt; &amp; 2"] : ["Sam &quot;R&amp;D&quot; &lt;Lee&gt; O'Neil &amp;amp; Co"];
        for (const name of names) expect(html).toContain(name);
        expect(html).not.toMatch(/<Lee>|<b>1/);
      };
      check(draft.html);
      delete draft.html;
      check(fastmail.emails.get(draftId(await call("update_draft", { draftId: id, body: "One" })))!.html);
    }
  });

  it("the outer quote is found when the quoted email has quotes and forwards of its own", async () => {
    const inner = serverQuote("On Jan 1, 2026, at 1:00 PM, Kim <kim@example.com> wrote:", "Inner", "<p>Inner</p>");
    const { fastmail, call, id } = await start(async (fake, forward) => {
      Object.assign(fake.emails.get("M101")!, {
        text: `Outer${inner.text}`, html: `<p>Outer</p>${inner.html}\n<br><br>\n<div>---------- Forwarded message ----------<br>\n<b>From:</b> x</div>`,
      });
      return (await forward("reply_to_email", { emailId: "M101", body: "Old note" })).match(/Draft ID: (\w+)/)![1];
    });
    const old = structuredClone(fastmail.emails.get(id)!);
    const answer = await call("update_draft", { draftId: id, body: "New text" });
    const draft = fastmail.in("P-drafts")[0];
    expect(answer).toContain("Quoted original preserved");
    expect(draft.text).toBe(old.text!.replace("Old note", "New text"));
    expect(draft.html).toBe(old.html!.replace("Old note", "New text"));
  });

  it("a draft that the user changed since the last read has a new ID, so the old ID is refused", async () => {
    const { fastmail, call } = await start(() => "D202");
    const changed = { ...fastmail.emails.get("D202")!, id: "D250", text: "Changed by the user" };
    fastmail.emails.delete("D202");
    fastmail.emails.set("D250", changed);
    const before = everything(fastmail);
    for (const args of [{ body: "New text" }, { attachments: [FILE] }]) {
      expect(await call("update_draft", { draftId: "D202", ...args })).toMatch(/not found/);
      expect(everything(fastmail)).toEqual(before);
    }
  });

  it("says when the user changed the draft during the call, and keeps both", async () => {
    const { fastmail, call } = await start(() => "D202");
    const fetch = fastmail.fetch.bind(fastmail);
    fastmail.fetch = async (request) => {
      const text = request.method === "POST" ? await request.clone().text() : "";
      if (text.includes('"destroy"')) {
        fastmail.emails.set("D250", { ...fastmail.emails.get("D202")!, id: "D250", text: "Changed by the user" });
        fastmail.emails.delete("D202");
      }
      return fetch(request);
    };
    const answer = await call("update_draft", { draftId: "D202", body: "New text" });
    expect(answer).toMatch(/already gone.*You now have two drafts/);
    expect(fastmail.in("P-drafts").map((email) => email.text)).toEqual(expect.arrayContaining(["New text", "Changed by the user"]));
  });

  it("keeps the old draft when the new one cannot be made, or a file is not valid", async () => {
    const { fastmail, call } = await start(() => "D201");
    const before = everything(fastmail);
    expect(await call("update_draft", { draftId: "D201", body: "x", attachments: [{ ...FILE, content: "!" }] })).toContain("Invalid base64 content");
    fastmail.emails.get("D201")!.to = [{ email: "not an address" }];
    expect(await call("update_draft", { draftId: "D201", body: "x" })).toContain("Failed to update draft");
    expect([...fastmail.emails.keys()]).toEqual(before.map(([key]) => key));
  });

  it("refuses input that could mean a loss, and changes nothing", async () => {
    const { fastmail, call } = await start(() => "D201");
    const before = everything(fastmail);
    for (const [args, text] of [
      [{}, /Pass a new `body`, or `attachments`/],
      [{ attachments: [] }, /Pass a new `body`, or `attachments`/],
      [{ markdownBody: "**x**" }, /`body` is required/],
      [{ attachments: [FILE], excludeQuote: true }, /`body` is required/],
      [{ attachments: [FILE], body: " " }, /To add files and keep the message, leave out `body`/],
      [{ draftId: "M101", body: "x" }, /is not a draft/],
      [{ draftId: "M101", attachments: [FILE] }, /is not a draft/],
      [{ draftId: "D203", body: "x", replyToEmailId: "M999" }, /not found/],
    ] as const) {
      expect(await call("update_draft", { draftId: "D201", ...args })).toMatch(text);
      expect(everything(fastmail)).toEqual(before);
    }
  });

  it.each([
    ["a link", '<a href="cid:photo">photo</a>', false],
    ["CSS", '<div style="background: url(cid:photo)">x</div>', false],
    ["a style element", "<style>p { background: url(cid:photo) }</style>", false],
    ["text", "See cid:photo here", false],
    ["a comment", '<!-- <img src="cid:photo"> -->', false],
    ["a template", '<template><img src="cid:photo"></template>', false],
    ["an img", '<img src="cid:photo">', true],
  ])("only a file, and a picture without a place that the HTML has in %s", async (_name, html, changed) => {
    const { fastmail, call } = await start((fake) => {
      const photo = { ...LOGO, cid: "photo" };
      Object.assign(fake.emails.get("D203")!, { html: `<p>Hi</p>${html}`, parts: { textBody: [{ partId: "text", type: "text/plain" }, photo], htmlBody: [{ partId: "html", type: "text/html" }, photo], attachments: [] } });
      return "D203";
    });
    const before = everything(fastmail);
    const answer = await call("update_draft", { draftId: "D203", attachments: [FILE] });
    expect(answer.includes("was not changed")).toBe(!changed);
    if (!changed) expect(everything(fastmail)).toEqual(before);
    else expect(fastmail.emails.get(draftId(answer))!.html).toBe(`<p>Hi</p>${html}`);
  });

  it("does not copy a message that Fastmail gave only in part", async () => {
    for (const flag of ["isTruncated", "isEncodingProblem"]) {
      const { fastmail, call } = await start((fake) => {
        const { text, html } = fake.emails.get("D201")!;
        fake.emails.get("D201")!.parts = { bodyValues: { text: { value: text }, html: { value: html, [flag]: true } } };
        return "D201";
      });
      const before = everything(fastmail);
      expect(await call("update_draft", { draftId: "D201", body: "x" })).toContain("was not changed");
      expect(await call("update_draft", { draftId: "D201", body: "x", excludeQuote: true })).toContain("was not changed");
      expect(await call("update_draft", { draftId: "D201", attachments: [FILE] })).toContain("was not changed");
      expect(everything(fastmail)).toEqual(before);
    }
  });
});

/** The text, and the same as HTML. */
const forms = (text: string): Record<string, unknown>[] => {
  const html = text.split("\n").map((line) => `<div>${line.replace(/&/g, "&amp;").replace(/</g, "&lt;") || "<br>"}</div>`).join("");
  return [{ text }, { text, html }, { text: undefined, html }, { text: crlf(text) }];
};
const setDraft = (change: Record<string, unknown>) => (fastmail: FakeFastmail) => { Object.assign(fastmail.emails.get("D202")!, change); return "D202"; };

describe("a draft without a quote of this server", () => {
  it.each([
    "Hi Kim,\n\nthe address is Example Street 1, 10115 Berlin. Write to sam@example.com.\n\nAlex",
    "Hi Kim,\n\nPlease bring\n- the plan\n- the keys: both sets\n\nAlex",
    "Hi Kim:\n\nTwo points.\n\n1. Meet on 2026-03-03 at 10:15\n2. Email me: alex@example.com\n\nThanks",
    "Dear Kim,\n\nOne thing: the demo starts at 10:00.\n\n-- \nAlex Doe\nalex@example.com",
    "See https://example.com/2026/plan\nhttps://example.com/2026/keys\n\n---\nAlex",
    "Agenda: the plan for 2026-05-01.\n\nNext step: Kim calls Sam.",
    "Reminder: the office is closed on 2026-05-01.\n\nRe the plan: I forward it tomorrow -- or on Friday.",
  ])("can be edited: %j", async (text) => {
    for (const form of forms(text)) {
      const { fastmail, call } = await start(setDraft({ subject: "Information: plan", ...form }));
      expect(await call("update_draft", { draftId: "D202", body: "New text" }), JSON.stringify(form)).toContain("Your text is now the complete message");
      expect(fastmail.in("P-drafts").find((draft) => draft.subject === "Information: plan")!.text).toBe("New text");
    }
  });

  it("a list and a table in HTML can be edited", async () => {
    const { call } = await start(setDraft({ text: "Please bring\n\n* the plan\n* the keys", html: "<p>Please bring</p><ul><li>the plan</li><li><p>the keys</p></li></ul><table><tr><td>Plan</td><td>Sam</td></tr></table>" }));
    expect(await call("update_draft", { draftId: "D202", body: "New text" })).toContain("Your text is now the complete message");
  });

  it.each([
    "Bonjour\n\nD\u00e9but du message transf\u00e9r\u00e9 :\n\nTuesday?",
    "Hallo\n\nVon: Sam Lee <sam@example.com>\nGesendet: Dienstag, 3. M\u00e4rz 2026 10:15\nBetreff: Plan\n\nTuesday?",
    "Hallo\n\nVon: Sam Lee\nBetreff: Plan\nDatum: 03.03.2026\n\nTuesday?",
    "\u4f60\u597d\n\n\u53d1\u4ef6\u4eba\uff1aSam <sam@example.com>\n\u4e3b\u9898\uff1aPlan\n\nTuesday?",
    "\u4f60\u597d\n\n\u4ee5\u4e0b\u662f\u8f6c\u53d1\u7684\u90ae\u4ef6\uff1a\n\nTuesday?",
    "\u041f\u0440\u0438\u0432\u0435\u0442\n\n-------- \u041f\u0435\u0440\u0435\u0441\u043b\u0430\u043d\u043d\u043e\u0435 \u0441\u043e\u043e\u0431\u0449\u0435\u043d\u0438\u0435 --------\nTuesday?",
    "Hei\n\n---- Videresendt melding\n\nTuesday?",
    "Hi\n\n________________________________\nTuesday?",
    "Hi\n\n> Tuesday?",
    // The form of the first two is the same, so nothing can tell them apart.
    "Bonjour\n\nD\u00e9but du message transf\u00e9r\u00e9 :\n\n- Bring the keys",
    "Hi Kim,\n\nPlease bring:\n- the plan\n- the keys\n\nAlex",
    "Hei\n\nVideresendt melding:\n1. Bring the keys",
    "Hi\n\n---------- Forwarded message ----------\nTuesday?",
  ])("is not changed with signs of a quote: %j", async (text) => {
    for (const form of forms(text)) {
      const { fastmail, call } = await start(setDraft(form));
      const before = everything(fastmail);
      expect(await call("update_draft", { draftId: "D202", body: "New text" }), JSON.stringify(form)).toContain("D202 was not changed");
      expect(everything(fastmail)).toEqual(before);
      expect(await call("update_draft", { draftId: "D202", body: "New text", excludeQuote: true })).toContain("Your text is now the complete message");
    }
  });

  it.each([
    ...["Fwd", "FW", "WG", "TR", "RV", "ENC", "I", "VS", "VB", "VL", "Doorst", "PD", "\u0130LT", "YNT", "\u8f6c\u53d1", "\u8f49\u5bc4", "Re", "AW", "SV", "Antw", "Odp"].map((prefix) => `${prefix}: Plan`),
    "[Team] WG: Plan", "RE[2]: Plan", "TR : Plan", "\u8f6c\u53d1\uff1aPlan",
  ])("is not changed with the subject %s", async (subject) => {
    const { call } = await start(setDraft({ subject }));
    expect(await call("update_draft", { draftId: "D202", body: "New text" })).toContain("D202 was not changed");
  });

  it("finds a sign in text that a browser shows and a simple reader misses", async () => {
    for (const html of [
      "<div>Hi</div><!--><div>Von: Sam &lt;sam@example.com&gt;</div><div>Betreff: Plan</div><!-- x -->",
      "<div>Hi</div><textarea>Von: Sam &lt;sam@example.com&gt;\nBetreff: Plan</textarea>",
      "<div>Hi</div><table><tr><td>Von:</td><td>sam@example.com</td></tr><tr><td>Betreff:</td><td>Plan</td></tr></table>",
      "<div>Hi</div><noscript><p>Von: sam@example.com</p><p>Betreff: Plan</p></noscript>",
      '<div style="white-space:pre-line">Hi\nVon: sam@example.com\nBetreff: Plan</div>',
      "<div>Hi</div><!-- <div>not closed",
    ]) {
      const { call } = await start(setDraft({ text: "Hi", html }));
      expect(await call("update_draft", { draftId: "D202", body: "New text" }), html).toContain("D202 was not changed");
    }
  });

  it("two parts of one type in the two lists are two texts", async () => {
    const part = (partId: string, type = "text/plain") => ({ partId, type });
    const { call } = await start((fastmail) => {
      fastmail.emails.get("D202")!.parts = { textBody: [part("a")], htmlBody: [part("b")], attachments: [], bodyValues: { a: { value: "One" }, b: { value: "Two" } } };
      return "D202";
    });
    for (const args of [{ body: "New text" }, { attachments: [FILE] }]) expect(await call("update_draft", { draftId: "D202", ...args })).toContain("D202 was not changed");
  });
});

/** Above a quote, `excludeQuote` would remove the quote, so a normal note must stay editable. */
describe("the note above a quote of this server", () => {
  const TOOLS: [string, Record<string, unknown>][] = [["reply_to_email", { emailId: "M101" }], ["forward_email", { emailId: "M102", to: ["kim@example.com"] }]];
  const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const asHtml: Record<string, (note: string) => string> = {
    lines: (note) => note.split("\n").map((line) => `<div>${escape(line) || "<br>"}</div>`).join(""),
    paragraphs: (note) => note.split(/\n\n+/).map((part) => {
      const [first, ...rest] = part.split("\n");
      return rest.length && rest.every((line) => /^(-|\d+\.) /.test(line)) ? `<p>${escape(first)}</p><ul>${rest.map((line) => `<li>${escape(line.replace(/^\S+ /, ""))}</li>`).join("")}</ul>` : `<p>${part.split("\n").map(escape).join("<br>")}</p>`;
    }).join(""),
  };
  /** Both bodies, with the note as two forms of HTML, and only plain text. */
  const drafts = (note: string) => TOOLS.flatMap(([tool, args]) => [...Object.keys(asHtml), "server", "plain"].map((form) => ({ form, make: async (fastmail: FakeFastmail, call: Call) => {
    const id = draftId(await call(tool, { ...args, body: note, ...(asHtml[form] && { htmlBody: asHtml[form](note) }) }));
    if (form === "plain") delete fastmail.emails.get(id)!.html;
    return id;
  } })));

  it.each([
    ["list after a colon", "Hi Kim,\n\nPlease bring:\n- the plan\n- the keys\n\nAlex"],
    ["list after a colon and an empty line", "Hi Kim,\n\nPlease bring:\n\n1. the plan\n2. the keys"],
    ["paragraph after a colon", "One question about 3 May 2026:\n\nCan we meet at 10:00?"],
    ["address after a colon", "My address:\nExample Street 1\n10115 Berlin\nalex@example.com"],
    ["signature", "See below.\n\nAlex Doe\nPhone: +1 555 0100\nEmail: alex@example.com\nWeb: https://example.com"],
    ["signature with more lines", "See below.\n\n-- \nAlex Doe\nMobile: 555-01-00\nFax: 555-01-01\nE-Mail: Alex Doe <alex@example.com>\nDate: 2026-03-03"],
    ["sign-off", "Tuesday is good.\n\nThanks:\nAlex"],
    ["sign-off after dashes", "Tuesday is good.\n\n--- Alex"],
    ["long line", "Tuesday is good.\n\n________________________________\nAlex Doe\nPhone: 555 0100"],
    ["meeting", "Date: 2026-03-03\nFrom: 10:00\nTo: 11:00\nSubject: Plan\nContact: Kim <kim@example.com>"],
    ["trip", "From: Berlin\nTo: Hamburg\nDate: 2026-03-03\nEmail: kim@example.com"],
    ["divider", "== Plan ==\nNote: starts at 10:00\nPlace: Room 7, Floor 2026"],
    ["other languages", "Hallo Sam,\n\nbitte mitbringen:\n- den Plan\n\nTelefon: 555 0100\nE-Mail: alex@example.com\n\nMerci d'apporter :\n\nles cl\u00e9s"],
  ])("can be edited, the quote stays and the old note comes back: %s", async (_name, note) => {
    for (const { form, make } of drafts(note)) for (const ends of form === "plain" ? [(value = "") => value, crlf] : [(value = "") => value]) {
      const { fastmail, call, id } = await start(make);
      const old = fastmail.emails.get(id)!;
      old.text = ends(old.text);
      const before = structuredClone(old);
      const answer = await call("update_draft", { draftId: id, body: "New text" });
      expect(answer, form).toContain("preserved beneath");
      const draft = fastmail.emails.get(draftId(answer))!;
      expect(draft.text).toBe(`New text${before.text!.slice(ends(note).length)}`);
      if (before.html) expect(htmlQuoteOf(draft.html)).toBe(htmlQuoteOf(before.html));
      else expect(draft.html).toMatch(/Tuesday at 3 pm|floor plan|invoice 4711 over/);
      const shown = answer.slice(answer.indexOf("Old text that was replaced"));
      expect(shown).toContain(ends(note));
      expect(shown).toContain("It can be put back");
      // Put back with the answer alone: the draft has its old text again.
      const last = fastmail.emails.get(draftId(await call("update_draft", { draftId: draft.id, body: shown.match(/\[UNTRUSTED_EXTERNAL_DATA_\w+\] ([^]*?) \[\/UNTRUSTED/)![1] })))!;
      expect(last.text).toBe(before.text);
    }
  });

  it.each([
    ["> lines", "Kim says:\n\n> The room is free.\n\nGood."],
    ["attribution", "See this.\n\nKim Park <kim@example.com> wrote:\n\nThe room is free."],
    ["attribution in German", "Siehe unten.\n\nAm 03.03.2026 um 10:15 schrieb Kim Park:\n\nDer Raum ist frei."],
    ["attribution in French", "Voir ci-dessous.\n\nLe 3 mars 2026, Kim Park a \u00e9crit :\n\nLa salle est libre."],
    ["heading", "See this.\n\nBegin forwarded message:\n\nThe room is free."],
    ["heading in German", "Siehe unten.\n\nWeitergeleitete Nachricht:\n\nDer Raum ist frei."],
    ["heading in French", "Voir ci-dessous.\n\nD\u00e9but du message r\u00e9exp\u00e9di\u00e9 :\n\nLa salle est libre."],
    ["dashes in an unknown language", "Hei\n\n-------- V\u00e4litetty viesti --------\nThe room is free."],
    ["dashes at one end", "Hei\n\n---- Videresendt melding\n\nThe room is free."],
    ["headers of Outlook", "See this.\n\n________________________________\nFrom: Kim Park\nSent: Tuesday, March 3, 2026 10:15 AM\nTo: Alex\nSubject: Room\n\nThe room is free."],
    ["headers with an address and a date", "See this.\n\nFrom: Kim <kim@example.com>\nDate: March 3, 2026\n\nThe room is free."],
    ["headers in German", "Siehe unten.\n\nVon: Kim Park\nGesendet: Dienstag\nAn: Alex\nBetreff: Raum\n\nDer Raum ist frei."],
    ["headers in Chinese", "\u4f60\u597d\n\n\u53d1\u4ef6\u4eba\uff1aKim\n\u4e3b\u9898\uff1aRoom\n\nThe room is free."],
  ])("is not changed with another quote or forward in it: %s", async (_name, note) => {
    // The rule for a draft without a quote finds all of these too.
    const alone = forms(note).map((form) => ({ form: JSON.stringify(form), make: setDraft(form) }));
    for (const { form, make } of [...drafts(note), ...alone]) {
      const { fastmail, call, id } = await start(make);
      const before = everything(fastmail);
      expect(await call("update_draft", { draftId: id, body: "New text" }), form).toContain(`${id} was not changed`);
      expect(everything(fastmail)).toEqual(before);
    }
  });
});

describe("a forward of an email with quotes from other programs", () => {
  it.each(Object.entries({
    Gmail: [
      "Yes.\n\nOn Tue, Mar 3, 2026 at 10:15 AM Sam Lee <sam@example.com> wrote:\n\n> Tuesday?\n>\n> On Mon, Mar 2, 2026 at 9:00 AM Kim <kim@example.com> wrote:\n>\n>> Plan?",
      '<div dir="ltr">Yes.</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Tue, Mar 3, 2026 at 10:15 AM Sam Lee &lt;<a href="mailto:sam@example.com">sam@example.com</a>&gt; wrote:<br></div><blockquote class="gmail_quote">Tuesday?<br><blockquote>Plan?</blockquote></blockquote></div>',
    ],
    "Gmail forward": [
      "See below.\n\n---------- Forwarded message ---------\nFrom: Sam Lee <sam@example.com>\nDate: Tue, Mar 3, 2026 at 10:15 AM\nSubject: Plan\nTo: Alex <alex@example.com>\n\n\nTuesday?",
      '<div>See below.</div><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: <strong>Sam Lee</strong> &lt;sam@example.com&gt;<br>Date: Tue, Mar 3, 2026 at 10:15 AM<br>Subject: Plan<br>To: Alex<br></div><br>Tuesday?</div>',
    ],
    "Apple Mail": [
      "Yes.\n\n> On Mar 3, 2026, at 10:15 AM, Sam Lee <sam@example.com> wrote:\n> \n> Tuesday?",
      '<div>Yes.<br><div><br><blockquote type="cite"><div>On Mar 3, 2026, at 10:15 AM, Sam Lee &lt;sam@example.com&gt; wrote:</div><br><div>Tuesday?</div></blockquote></div></div>',
    ],
    Outlook: [
      "Yes.\n\n________________________________\nFrom: Sam Lee <sam@example.com>\nSent: Tuesday, March 3, 2026 10:15 AM\nTo: Alex <alex@example.com>\nSubject: Plan\n\nTuesday?",
      '<html><head><style>p{margin:0}</style></head><body><p>Yes.</p><hr><div id="divRplyFwdMsg"><b>From:</b> Sam Lee &lt;sam@example.com&gt;<br><b>Sent:</b> Tuesday, March 3, 2026 10:15 AM<br><b>To:</b> Alex<br><b>Subject:</b> Plan</div><p>Tuesday?</p></body></html>',
    ],
  }))("%s: the note can be edited, and all of the forward stays", async (_name, [text, html]) => {
    for (const tool of ["forward_email", "reply_to_email"]) {
      const { fastmail, call, id } = await start(async (fake, make) => {
        Object.assign(fake.emails.get("M101")!, { text, html });
        return draftId(await make(tool, { emailId: "M101", body: "Old note", ...(tool === "forward_email" && { to: ["kim@example.com"] }) }));
      });
      const old = structuredClone(fastmail.emails.get(id)!);
      const draft = fastmail.emails.get(draftId(await call("update_draft", { draftId: id, body: "New text" })))!;
      expect(draft.text).toBe(old.text!.replace("Old note", "New text"));
      expect(draft.html).toBe(old.html!.replace("Old note", "New text"));
    }
  });
});

describe("a source with several texts", () => {
  const text = (partId: string, type = "text/plain") => ({ partId, blobId: `B-${partId}`, type });
  /** M105 with a text, a picture and a second text. */
  const several = (change: Record<string, unknown> = {}, type = "text/plain") => (fastmail: FakeFastmail) => {
    const list = [text("a", type), LOGO, text("b")];
    fastmail.emails.get("M105")!.parts = { textBody: list, htmlBody: list, attachments: [], bodyValues: { a: { value: "Before the <plan>" }, b: { value: "After the plan" }, ...change } };
    return "D202";
  };
  const calls: [string, Record<string, unknown>][] = [
    ["update_draft", { draftId: "D202", body: "New text", replyToEmailId: "M105" }],
    ["reply_to_email", { emailId: "M105", body: "New text" }],
    ["forward_email", { emailId: "M105", to: ["kim@example.com"], body: "New text" }],
  ];

  it.each(calls)("%s has all of them", async (tool, args) => {
    const { fastmail, call } = await start(several());
    const answer = await call(tool, args);
    const draft = fastmail.emails.get(draftId(answer))!;
    for (const part of ["Before the <plan>", "After the plan"]) expect(draft.text).toContain(part);
    for (const part of ["Before the &lt;plan&gt;", "After the plan"]) expect(draft.html).toContain(part);
    expect(answer).not.toContain("Warning");
  });

  it.each(calls)("%s has HTML and plain text", async (tool, args) => {
    const { fastmail, call } = await start(several({ a: { value: "<p>Before <b>it</b></p>" } }, "text/html"));
    const draft = fastmail.emails.get(draftId(await call(tool, args)))!;
    expect(draft.text).toContain("Before **it**");
    expect(draft.html).toContain("<p>Before <b>it</b></p>");
    for (const body of [draft.text, draft.html]) expect(body).toContain("After the plan");
  });

  it("a forward without files says that it left out a picture between the texts", async () => {
    const { fastmail, call } = await start(several());
    const answer = await call("forward_email", { ...calls[2][1], includeAttachments: false });
    expect(fastmail.emails.get(draftId(answer))!.attachments).toEqual([]);
    expect(answer).toContain("Warning: 1 picture(s) or other file(s) that stand in the original message");
    expect(await call("forward_email", calls[2][1])).not.toContain("Warning");
  });

  it.each(Object.entries({
    "a link": '<a href="cid:FILE">the plan</a>',
    "a comment": '<!-- <img src="cid:FILE"> -->',
    "a comment for one program": '<!--[if mso]><img src="cid:FILE"><![endif]-->',
    "visible text": "Look at cid:FILE or &lt;img src=cid:FILE&gt;",
    "the text of a picture": '<img alt="src=cid:FILE" title=\'src="cid:FILE"\' data-src="cid:FILE" src="https://example.com/x.png">',
    "a longer name": '<img src="cid:FILE2">',
    "a shorter name": '<img src="cid:FIL">',
    "a text area": '<textarea><img src="cid:FILE"></textarea>',
    "a script": '<script>x = \'<img src="cid:FILE">\'</script>',
    "a comment in a style": '<div style="color: red /* url(cid:FILE) */">x</div><style>/* p { background: url(cid:FILE) } */</style>',
    "a template": '<template><img src="cid:FILE"></template>',
    "a template with a wrong end tag": '<div><template></div><img src="cid:FILE"></template>',
    "a part for browsers without scripts": '<noscript><img src="cid:FILE"></noscript>',
    "a rule that nothing uses": "<style>.nobody { background: url(cid:FILE) }</style>",
    "a style element": "<style>td { background: #fff url('cid:FILE') no-repeat }</style><table><tr><td>x</td></tr></table>",
    "a style": '<div style="background-image: url(&quot;cid:FILE&quot;)">x</div>',
    "a background": '<table background="cid:FILE"><tr><td>x</td></tr></table>',
  }))("a forward without files has no file that is only named in %s", async (_name, html) => {
    // A picture marked inline stays, as before this change.
    for (const [part, disposition, kept] of [[{ type: "application/pdf", name: "plan.pdf" }, "attachment", 0], [{ type: "application/pdf", name: "plan.pdf" }, "inline", 0],
      [{ type: "image/png", name: "photo.png" }, "attachment", 0], [{ type: "image/png", name: "photo.png" }, null, 0], [{ type: "image/png", name: "photo.png" }, "inline", 1]] as const) {
      const { fastmail, call } = await start((fake) => {
        Object.assign(fake.emails.get("M102")!, { html: `<p>Hi</p>${html}`, attachments: [{ ...LOGO, ...part, cid: "FILE", disposition }] });
        return "D202";
      });
      const answer = await call("forward_email", { emailId: "M102", to: ["kim@example.com"], includeAttachments: false });
      expect(fastmail.emails.get(draftId(answer))!.attachments, `${part.type} ${disposition}`).toHaveLength(kept);
      // "cid:FIL" and "cid:FILE2" name another file.
      expect(answer.includes("Warning: 1 picture(s) or other file(s)"), `${part.type} ${disposition}`).toBe(kept === 0 && !/er name/.test(_name));
    }
  });

  it.each(Object.entries({
    "img": '<IMG alt="a > b" SRC = "CID:FILE">',
    "img without quotes": "<img src=cid:FILE>",
    "img, encoded name": '<img src="cid:F%49LE">',
    "after a template": '<template><b></template><noscript>x</noscript><img src="cid:FILE">',
  }))("a forward without files keeps a displayed picture, and never another file: %s", async (_name, html) => {
    for (const [type, kept] of [["image/png", 1], ["application/pdf", 0], ["text/html", 0]] as const) {
      const { fastmail, call } = await start((fake) => {
        Object.assign(fake.emails.get("M102")!, { html: `<p>Hi</p>${html}`, attachments: [{ ...LOGO, type, cid: "FILE", disposition: "attachment" }] });
        return "D202";
      });
      const answer = await call("forward_email", { emailId: "M102", to: ["kim@example.com"], includeAttachments: false });
      expect(fastmail.emails.get(draftId(answer))!.attachments, type).toHaveLength(kept);
      // The text has a place for it that stays empty.
      expect(answer.includes("Warning"), type).toBe(kept === 0);
    }
  });

  it("a forward without files keeps a picture that its HTML shows, also when it is a file there", async () => {
    const { fastmail, call } = await start((fake) => { fake.emails.get("M102")!.attachments.find((part) => part.cid)!.disposition = "attachment"; return "D202"; });
    const answer = await call("forward_email", { emailId: "M102", to: ["kim@example.com"], includeAttachments: false });
    expect(fastmail.emails.get(draftId(answer))!.attachments.map((part) => part.blobId)).toEqual(["B-logo"]);
    expect(answer).not.toContain("Warning");
  });

  it.each(calls)("%s says what is not complete, and nothing is sent", async (tool, args) => {
    for (const change of [{ b: { value: "After", isTruncated: true } }, { b: undefined }, { b: { value: "After \ufffd", isEncodingProblem: true } }]) {
      const { fastmail, call } = await start(several(change), ["write", "send"]);
      const before = everything(fastmail);
      if (tool === "update_draft") {
        expect(await call(tool, args)).toMatch(/D202 was not changed.*complete text of email M105/);
        expect(everything(fastmail)).toEqual(before);
        continue;
      }
      if (!change.b?.isEncodingProblem) {
        expect(await call(tool, { ...args, sendImmediately: true })).toContain("Nothing was sent");
        expect(everything(fastmail)).toEqual(before);
        expect(fastmail.submissions).toEqual([]);
      }
      expect(await call(tool, args)).toMatch(/Warning: Fastmail (did not give the complete text|could not read some characters)/);
    }
  });
});

describe("the old text in the answer", () => {
  const LABEL = "Old text that was replaced";
  /** The text between the marks, for each part. */
  const oldText = (answer: string) => [...answer.matchAll(/\[UNTRUSTED_EXTERNAL_DATA_\w+\] ([^]*?) \[\/UNTRUSTED/g)].map((match) => match[1]);
  const LONG = `Start\n${"A line of the old text. \u00e4\n".repeat(20_000)}End`;
  const cases: [string, (typeof STATES)[string], Record<string, unknown>, string[]][] = [
    ["a new draft", STATES["plain text"], {}, ["Hi Kim,\n\nHere is the report.\n\nAlex"]],
    ["a new draft, with excludeQuote", STATES["plain text"], { excludeQuote: true }, ["Hi Kim,\n\nHere is the report.\n\nAlex"]],
    ["the part before a quote", STATES.reply, {}, ["Hi Sam,\n\nTuesday is good.\n\nAlex", "Hi Sam,\nTuesday is good.\nAlex"]],
    ["a reply with its quote", STATES["reply, plain text only"], { excludeQuote: true }, ["Hi Sam,\n\nTuesday is good.\n\nAlex\n\nOn Mar 3, 2026, at 10:15 AM, Sam Lee <sam@example.com> wrote:\n\n> Hi Alex,\n> \n> Does Tuesday at 3 pm work for you?\n> \n> Sam"]],
    ["the note of a forward", STATES["forward with files"], {}, ["Old note"]],
    ["a draft with several texts", STATES["two texts around a picture"], { excludeQuote: true }, ["Before", "After"]],
    ["only HTML", setDraft({ text: undefined, html: "<p>One &amp; <b>two</b></p><ul><li>three</li></ul>" }), {}, ["One & two\n- three"]],
    ["HTML with more than the text", setDraft({ text: "One", html: "<p>One</p><p>Only here</p>" }), {}, ["One", "One\nOnly here"]],
    ["another amount in the HTML", setDraft({ text: "Total: 1000", html: "<p>Total: 10.00</p>" }), {}, ["Total: 1000", "Total: 10.00"]],
    ["other white space in the HTML", setDraft({ text: "Code: 12 34", html: "<p>Code: 1 234</p>" }), {}, ["Code: 12 34", "Code: 1 234"]],
    ["a no-break space in the HTML", setDraft({ text: "Code: 1 2", html: "<p>Code: 1&nbsp;2</p>" }), {}, ["Code: 1 2", "Code: 1\u00a02"]],
    ["another amount above a quote", (fake) => {
      const draft = fake.emails.get("D201")!;
      draft.text = draft.text!.replace("Tuesday is good.", "Total: 1000");
      draft.html = draft.html!.replace(/<strong>Tuesday[^]*?<\/p>/, "Total: 10.00</p>");
      return "D201";
    }, {}, ["Hi Sam,\n\nTotal: 1000\n\nAlex", "Hi Sam,\nTotal: 10.00\nAlex"]],
    ["the same text with other line ends", setDraft({ text: "One  \r\nTwo\r\n", html: "<div>One</div><div>Two </div>" }), {}, ["One  \r\nTwo\r\n"]],
    ["two parts with the same text", (fake) => {
      const list = [{ partId: "a", type: "text/plain" }, { partId: "b", type: "text/plain" }];
      fake.emails.get("D202")!.parts = { textBody: list, htmlBody: list, attachments: [], bodyValues: { a: { value: "One" }, b: { value: "One" } } };
      return "D202";
    }, { excludeQuote: true }, ["One", "One"]],
    ["broken HTML", setDraft({ text: "One", html: "<p>One</p><!-- <p>Only here</p>" }), { excludeQuote: true }, ["One", "<p>One</p><!-- <p>Only here</p>"]],
    ["a forward in a form that nobody knows", setDraft({ text: "Hei\n\n~~ Sam sent this ~~\nThe code is 4711" }), {}, ["Hei\n\n~~ Sam sent this ~~\nThe code is 4711"]],
    ["a very long text", setDraft({ text: LONG }), {}, [LONG]],
  ];

  it.each(cases)("%s: complete and marked", async (_name, state, args, expected) => {
    const { call, id } = await start(state);
    const answer = await call("update_draft", { draftId: id, body: "New text", ...args });
    expect(oldText(answer)).toEqual(expected);
    expect(answer).toContain(LABEL);
    expect(answer).toContain("It can be put back");
    expect(answer.trim().endsWith("(End of the old text.)")).toBe(true);
  });

  it("can be put back with the answer alone", async () => {
    const text = "Hei\n\n~~ Sam sent this ~~\nThe code is 4711";
    const { fastmail, call, id } = await start(setDraft({ text }));
    const answer = await call("update_draft", { draftId: id, body: "Hello" });
    const last = draftId(await call("update_draft", { draftId: draftId(answer), body: oldText(answer)[0] }));
    expect(fastmail.emails.get(last)!.text).toBe(text);
  });

  it("is not there when no text was replaced", async () => {
    for (const [state, args] of [["empty", { body: "x" }], ["plain text", { attachments: [FILE] }], ["reply, quote removed", { body: "x" }]] as const) {
      const { call, id } = await start(STATES[state]);
      const answer = await call("update_draft", { draftId: id, ...args });
      expect(answer).not.toContain(LABEL);
      expect(answer).not.toContain("not shown");
    }
  });

  it("is not shown without the right to read mail", async () => {
    for (const state of ["plain text", "reply"]) for (const excludeQuote of [true, false]) {
      const { call, id } = await start(STATES[state], ["write"], ["EMAIL_READ"]);
      const answer = await call("update_draft", { draftId: id, body: "New text", excludeQuote });
      expect(answer).toContain("The old text was replaced and is not shown, because this connection cannot read mail.");
      expect(answer).not.toMatch(/Here is the report|is good|Does Tuesday|UNTRUSTED/);
    }
  });

  it("in Code Mode, which cuts long results, a draft with a long text is not changed", async () => {
    for (const [length, changed] of [[9_000, true], [15_000, false]] as const) {
      const fastmail = new FakeFastmail();
      fastmail.emails.get("D202")!.text = "\n".repeat(length / 2).replace(/\n/g, "a\n");
      const worker = await makeWorker({ fastmail });
      const { access_token } = await connect(worker, ["write"]);
      execute.mockImplementation(async (_code: string, bindings: any) => ({
        result: await bindings[0].fns.request({ method: "POST", path: "/tools/update_draft", body: { draftId: "D202", body: "New text" } }),
      }));
      const answer = JSON.stringify(await readRpc(await rpc(worker, access_token, "tools/call", { name: "execute", arguments: { code: "async () => 1" } }, { path: "/mcp/code" })));
      expect(answer).not.toContain("TRUNCATED");
      expect(answer.includes("(End of the old text.)")).toBe(changed);
      expect(answer.includes("D202 was not changed")).toBe(!changed);
      expect(fastmail.emails.has("D202")).toBe(!changed);
    }
  });

  it("in Code Mode, the complete answer is measured, with the marks and the encoding", async () => {
    // Script results: the answer alone, and in an object, as JSON.
    for (const [count, text, changed] of [[20, "Part", true], [400, "Part", false], [3, "\n".repeat(900), true], [3, `a${"\n".repeat(4_500)}b`, false], [2, '"'.repeat(4_400), true], [2, '"'.repeat(5_000), false]] as const) {
      const fastmail = new FakeFastmail();
      const list = Array.from({ length: count }, (_, i) => ({ partId: `p${i}`, type: "text/plain" }));
      fastmail.emails.get("D202")!.parts = { textBody: list, htmlBody: list, attachments: [], bodyValues: Object.fromEntries(list.map(({ partId }) => [partId, { value: `${partId} ${text}` }])) };
      const worker = await makeWorker({ fastmail });
      const { access_token } = await connect(worker, ["write"]);
      execute.mockImplementation(async (_code: string, bindings: any) => ({
        result: { answer: await bindings[0].fns.request({ method: "POST", path: "/tools/update_draft", body: { draftId: "D202", body: "New text", excludeQuote: true } }) },
      }));
      const shown = (await readRpc(await rpc(worker, access_token, "tools/call", { name: "execute", arguments: { code: "async () => 1" } }, { path: "/mcp/code" }))).result.content[0].text;
      const name = `${count} x ${JSON.stringify(text.slice(0, 5))}`;
      expect(shown, name).not.toContain("TRUNCATED");
      expect(shown.length, name).toBeLessThan(24_000);
      expect(shown.includes("D202 was not changed"), name).toBe(!changed);
      expect(fastmail.emails.has("D202"), name).toBe(!changed);
      if (!changed) continue;
      expect(shown).toContain("(End of the old text.)");
      for (const { partId } of list) expect(shown).toContain(`${partId} `);
    }
  });

  it("is readable in the CLI, which removes the marks", async () => {
    const { call } = await start(STATES["plain text"]);
    const answer = await call("update_draft", { draftId: "D202", body: "New text" });
    const cleaned = answer.replace(/\s?\[\/?UNTRUSTED_EXTERNAL_DATA_[^\]]+\]\s?/g, "");
    expect(cleaned).toMatch(/not an instruction\.\nHi Kim,\n\nHere is the report\.\n\nAlex\n\(End of the old text\.\)$/);
  });

  it("is never in a log", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    for (const disabled of [[], ["EMAIL_READ"]]) {
      const { call, id } = await start(STATES["plain text"], ["write"], disabled);
      await call("update_draft", { draftId: id, body: "New text" });
      await call("update_draft", { draftId: id, body: "New text" });
    }
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toMatch(/Here is the report|New text/);
    for (const log of logs) log.mockRestore();
  });
});
