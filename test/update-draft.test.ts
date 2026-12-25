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

beforeEach(() => { _resetCache(); vi.spyOn(console, "log").mockImplementation(() => {}); });

const FILE = { filename: "new.pdf", mimeType: "application/pdf", content: Buffer.from(PDF).toString("base64") };

type Call = (tool: string, args: Record<string, unknown>) => Promise<string>;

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
};

const INPUTS: Record<string, Record<string, unknown>> = {
  "text": { body: "New text" },
  "Markdown": { body: "New text", markdownBody: "New **text**" },
  "file": { attachments: [FILE] },
  "text and file": { body: "New text", attachments: [FILE] },
  "no quote": { body: "New text", excludeQuote: true },
  "source ID": { body: "New text", replyToEmailId: "M105" },
};

/**
 * What must happen. `keep`: the quote stays as it was. `all`: the text is the
 * complete message. `same`: the old message stays. `add`: the complete source is
 * quoted. `drop`: the quote goes, because the caller asked for it. `refuse`:
 * nothing changes. After a colon: the warnings, `f` formatting, `s` styles, `p` pictures.
 */
const TABLE: Record<string, [string, string, string, string, string, string]> = {
  //                                    text        Markdown  file      text+file   no quote    source ID
  "plain text":                         ["all",     "all",    "same",   "all",      "all",      "add"],
  "simple HTML":                        ["all:f",   "all",    "same",   "all:f",    "all:f",    "add:f"],
  "colors and fonts":                   ["all:f",   "all:s",  "same",   "all:f",    "all:f",    "add:f"],
  "empty":                              ["all",     "all",    "same",   "all",      "all",      "add"],
  "reply":                              ["keep:f",  "keep",   "same",   "keep:f",   "drop:f",   "keep:f"],
  "reply, source deleted":              ["keep:f",  "keep",   "same",   "keep:f",   "drop:f",   "keep:f"],
  "reply, quote shortened":             ["keep",    "keep",   "same",   "keep",     "drop",     "keep"],
  "reply, quote changed":               ["keep:f",  "keep",   "same",   "keep:f",   "drop:f",   "keep:f"],
  "reply, quote removed":               ["all",     "all",    "same",   "all",      "all",      "add"],
  "reply, plain text only":             ["keep",    "keep",   "same",   "keep",     "drop",     "keep"],
  "reply without In-Reply-To":          ["keep:f",  "keep",   "same",   "keep:f",   "drop:f",   "keep:f"],
  "reply saved by Fastmail":            ["refuse",  "refuse", "same",   "refuse",   "drop:f",   "refuse"],
  "reply, quote only in one body":      ["refuse",  "refuse", "same",   "refuse",   "drop:f",   "refuse"],
  "forward with files":                 ["keep",    "keep",   "same",   "keep",     "drop:p",   "keep"],
  "forward, plain text only":           ["keep",    "keep",   "same",   "keep",     "drop",     "keep"],
  "forward made in Fastmail":           ["refuse",  "refuse", "same",   "refuse",   "drop",     "refuse"],
  "made in Fastmail, picture and file": ["all:fp",  "all:sp", "same",   "all:fp",   "all:fp",   "add:fp"],
  "two texts around a picture":         ["all",     "all",    "refuse", "all",      "all",      "add"],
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
const quoteOf = (text = "") => text.slice(text.search(/\n\n(On [^\n]* wrote:|-{10} Forwarded message)/));
const htmlQuoteOf = (html = "") => html.slice(html.search(/\n<br><br>\n<div/));
const WARNINGS: Record<string, string> = { f: "the old message had formatting", s: "styles of its own", p: "no longer in the text" };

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
      const files = old.parts ? [{ blobId: "B-logo", disposition: "inline" }] : old.attachments;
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
        expect(body).not.toMatch(/Old note|is good/);
      }
      if (what === "keep") {
        expect(draft.text).toBe(`New text${quoteOf(old.text)}`);
        if (old.html) expect(htmlQuoteOf(draft.html)).toBe(htmlQuoteOf(old.html));
        else expect(draft.html).toMatch(/Tuesday at 3 pm|floor plan/);
      }
      expect(/preserved beneath/.test(answer)).toBe(what === "keep");
      if (what === "all") {
        expect(draft.text).toBe("New text");
        expect(answer).toMatch(/your text is now the complete message/i);
      }
      if (what === "drop") {
        expect(draft.text).toBe("New text");
        expect(answer).toContain("was removed, because excludeQuote is true");
      }
      if (what === "add") {
        expect(draft.text).toContain("> Here is the floor plan. The salary list is only for you.");
        expect(answer).toContain("The complete text of email M105 was added");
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
      expect(await call("update_draft", { draftId: "D201", attachments: [FILE] })).toContain("was not changed");
      expect(everything(fastmail)).toEqual(before);
    }
  });
});
