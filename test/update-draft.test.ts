/**
 * `update_draft` replaces a draft and deletes the old one. For each state of a
 * draft and each input, it either changes nothing and says so, or it keeps all
 * that the user did not ask to change, and warns about the rest.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: vi.fn(), normalizeCode: (code: string) => code }));

import { _resetCache } from "../src/permissions";
import { FakeFastmail, PDF, serverQuote } from "./helpers/fake-fastmail";
import { callTool, connect, makeWorker } from "./helpers/worker";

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
  "text and picture without cid": (fastmail) => {
    const text = { partId: "text", type: "text/plain" };
    fastmail.emails.get("D202")!.parts = { textBody: [LOGO, text], htmlBody: [LOGO, text], attachments: [] };
    return "D202";
  },
  "HTML and picture without cid": (fastmail) => {
    fastmail.emails.get("D203")!.parts = { textBody: [{ partId: "text", type: "text/plain" }, LOGO], htmlBody: [{ partId: "html", type: "text/html" }, LOGO], attachments: [] };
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
  "reply without In-Reply-To":               ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "keep:f"],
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
  "localized heading, no reply header":      ["all",     "all",     "same",    "all",     "all",     "add",     "add"],
  "text and picture without cid":            ["all:m",   "all:m",   "refuse",  "all:m",   "all:m",   "add:m",   "add:m"],
  "HTML and picture without cid":            ["all:fm",  "all:m",   "refuse",  "all:fm",  "all:fm",  "add:fm",  "add:fm"],
  "special characters in the sender name":   ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "special characters, before this change":  ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "keep"],
  "forward, special characters":             ["keep",    "keep",    "same",    "keep",    "drop",    "refuse",  "refuse"],
  "reply, wrapper written in another way":   ["keep:f",  "keep",    "same",    "keep:f",  "drop:f",  "refuse",  "keep:f"],
};

async function start(state: (typeof STATES)[string], levels: ("write" | "send")[] = ["write"]) {
  const fastmail = new FakeFastmail();
  const worker = await makeWorker({ fastmail });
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
const WARNINGS: Record<string, string> = { f: "the old message had formatting", s: "styles of its own", p: "no longer in the text", m: "stood between or after the text" };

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
        expect(answer).toContain("The message is the same as before");
      } else {
        expect(draft.text!.startsWith("New text")).toBe(true);
        expect(draft.html).toContain(input === "Markdown" ? "New <strong>text</strong>" : "New text");
        expect(body).not.toMatch(/Old note|old note|Pasted text|is good/);
      }
      if (what === "keep") {
        expect(draft.text).toBe(`New text${quoteOf(old.text)}`);
        if (old.html) expect(htmlQuoteOf(draft.html)).toBe(htmlQuoteOf(old.html));
        else expect(draft.html).toMatch(/Tuesday at 3 pm|floor plan/);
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
    expect(answer).toContain("Warning: 1 picture(s) or other media");
    expect(await call("forward_email", calls[2][1])).not.toContain("Warning");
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
