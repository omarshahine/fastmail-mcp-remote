/**
 * The body of a draft, for `update_draft`: where the user's message ends and the
 * quoted or forwarded message begins, and if the body can be written again.
 *
 * `update_draft` deletes the old draft, so this module fails closed. A place counts
 * as the boundary only if `reply_to_email` or `forward_email` wrote it, if it is the
 * only one, and if the plain text and the HTML name the same message there. "none"
 * needs a complete body without any sign of a reply. All else is "unclear", and then
 * the caller must not edit.
 *
 * The quote always comes from the draft and never from the source email, because the
 * user may have shortened it, and the source may be gone.
 */

import { htmlToMarkdown } from "./html-to-markdown";

const FORWARD_SEPARATOR = "---------- Forwarded message ----------";
const FORWARD_HEADER = /^(From|Date|Subject|To|Cc): (.*)$/;
/** The line that `reply_to_email` writes. The date is never localized. */
const ATTRIBUTION = /^On (?:[A-Z][a-z]{2} \d{1,2}, \d{4}, at \d{1,2}:\d{2}\s[AP]M|Invalid Date, at Invalid Date), .* <[^<>\s]*> wrote:$/;

/** Lines that begin a quote or a forward in this or another mail program. */
const ANY_BOUNDARY = /^(On\b.*\bwrote:|-{2,}\s*(forwarded|original) message\s*-{2,}|begin forwarded message:)$/i;
/** Other signs of a quote, in plain text or HTML. */
const QUOTE_SIGNS = /<blockquote|^[ \t]*>|\btype\s*=\s*["']?cite|\b(?:class|id)\s*=\s*["']?[^"'<>]{0,200}(?:quote|cite|rplyfwd)|\bwrote:[ \t]*(?:<|$)|^[ \t*]*From:.*(?:\r?\n[ \t]*){1,2}\*?(?:Sent|Date|To|Subject):/im;

const PLAIN_WRAPPER = /<div style="white-space: pre-wrap;">/g;
const FORMATTING = /<(a|b|strong|i|em|u|s|del|h[1-6]|ul|ol|table|blockquote|pre|code|img|hr)\b/i;
const OWN_STYLES = /<(font|style)\b|\s(style|bgcolor|color)=/i;

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function decodeHtml(value: string): string {
  const names: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (all, decimal, hex, name) => {
    if (name) return names[name.toLowerCase()];
    const code = parseInt(decimal ?? hex, decimal ? 10 : 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** Fastmail and the runtime can write another kind of space, for example before "AM". */
export const oneSpace = (value: string) => value.replace(/\s+/g, " ").trim();

// ── Writing ──────────────────────────────────────────────────

/** The quote of a reply. `attribution` is text, `content` is HTML. */
export function replyQuoteHtml(attribution: string, content: string): string {
  return `
<br><br>
<div style="color: #666;">${escapeHtml(attribution)}</div>
<blockquote type="cite" style="margin: 10px 0 0 0; padding: 0 0 0 10px; border-left: 2px solid #ccc;">
${content}
</blockquote>`;
}

/** The forwarded message. The header values and `text` are text, `content` is HTML. */
export function forwardBlock(headers: [string, string][], text: string, content: string): { text: string; html: string } {
  return {
    text: `\n\n${FORWARD_SEPARATOR}\n${headers.map(([key, value]) => `${key}: ${value}`).join("\n")}\n\n${text}`,
    html: `
<br><br>
<div>${FORWARD_SEPARATOR}<br>
${headers.map(([key, value]) => `<b>${key}:</b> ${escapeHtml(value)}<br>`).join("\n")}
</div>
<br>
<div>
${content}
</div>`,
  };
}

export const quotedPre = (text: string) => `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(text)}</pre>`;
export const plainDiv = (text: string) => `<div style="white-space: pre-wrap;">${escapeHtml(text)}</div>`;

// ── Reading ──────────────────────────────────────────────────

const isMedia = (part: any) => /^(image|audio|video)\//i.test(part.type ?? "");
const isType = (part: any, type: string) => (part.type ?? "").toLowerCase() === type;

/** true: Fastmail gave the full text of this part. */
function isReadable(email: any, part: any): boolean {
  const body = email.bodyValues?.[part.partId];
  return typeof body?.value === "string" && !body.isTruncated && !body.isEncodingProblem;
}

export type SourceProblem = "missing" | "characters" | null;

/**
 * All text of an email that is quoted or forwarded. An email can have several text
 * parts, for example around a picture. `html` is null if there is only plain text.
 * `problem`: "missing" text, or "characters" that Fastmail could not decode.
 */
export function readSourceBody(email: any): { text: string; html: string | null; problem: SourceProblem } {
  const parts = (list: any[] | null | undefined) => (list ?? []).filter((part) => !isMedia(part));
  const value = (part: any): string => email.bodyValues?.[part.partId]?.value ?? "";
  const textParts = parts(email.textBody);
  const htmlParts = parts(email.htmlBody);
  const isHtml = (part: any) => !part.type || isType(part, "text/html");

  const html = htmlParts.some((part) => isHtml(part) && value(part))
    ? htmlParts.map((part) => (isHtml(part) ? value(part) : plainDiv(value(part)))).join("\n")
    : null;
  // An email with only HTML has its HTML part in textBody too.
  const text = textParts.map((part) => (isType(part, "text/html") ? htmlToMarkdown(value(part)) : value(part))).join("\n");
  const all = [...textParts, ...htmlParts].map((part) => email.bodyValues?.[part.partId]);
  return {
    text: text || (html ? htmlToMarkdown(html) : htmlParts.map(value).join("\n")),
    html,
    problem: all.some((body) => typeof body?.value !== "string" || body.isTruncated) ? "missing"
      : all.some((body) => body.isEncodingProblem) ? "characters" : null,
  };
}

export interface DraftBody {
  text?: string;
  html?: string;
  /** Fastmail gave the full text of each part. */
  readable: boolean;
  /** At most one plain text and one HTML part, each as an alternative of the other. */
  single: boolean;
  /** Pictures and other media that stand in the message by themselves, and not in the HTML. */
  looseMedia: number;
}

export function readDraftBody(draft: any): DraftBody {
  const lists: any[][] = [draft.textBody ?? [], draft.htmlBody ?? []];
  const texts = lists.map((list) => list.filter((part) => !isMedia(part)));
  const find = (type: string) => texts.flat().find((part) => isType(part, type));
  const read = (part: any): string | undefined => part && draft.bodyValues?.[part.partId]?.value;
  const html = read(find("text/html"));
  const media = new Map(lists.flat().filter(isMedia).map((part) => [part.partId ?? part.blobId, part]));
  return {
    text: read(find("text/plain")),
    html,
    readable: texts.flat().every((part) => (isType(part, "text/plain") || isType(part, "text/html")) && isReadable(draft, part)),
    single: texts.every((list) => list.length <= 1),
    looseMedia: [...media.values()].filter((part) => !part.cid || !html?.includes(`cid:${part.cid}`)).length,
  };
}

/** true: a new draft with the same text, HTML and attachments has the same message. */
export function canRebuild(body: DraftBody): boolean {
  return body.readable && body.single && body.looseMedia === 0;
}

// ── Finding the boundary ─────────────────────────────────────

interface Boundary {
  kind: "reply" | "forward";
  /** The attribution line, or the header lines of a forward. */
  names: string;
  start: number;
}

/** Every line at the top level that could begin a quote. null: not in the form that this server writes. */
function textBoundaries(text: string): (Boundary | null)[] {
  const lines: { value: string; start: number }[] = [];
  let at = 0;
  for (const value of text.split(/\r\n|\n|\r/)) {
    lines.push({ value, start: at });
    at += value.length;
    at += text.startsWith("\r\n", at) ? 2 : 1;
  }
  const line = (i: number) => lines[i]?.value.trim() ?? "";
  const found: (Boundary | null)[] = [];
  for (let i = 0; i < lines.length; i++) {
    // Mail programs break a long attribution line.
    if (!ANY_BOUNDARY.test(line(i))) {
      if (/^On\b/i.test(line(i)) && /\bwrote:$/.test(line(i + 1)) && !ANY_BOUNDARY.test(line(i + 1))) found.push(null);
      continue;
    }
    // The empty line before it, and the line break before that one, belong to the quote.
    const start = i >= 2 ? lines[i - 2].start + lines[i - 2].value.length : 0;
    let end = i + 1;
    if (line(i - 1) !== "") found.push(null);
    else if (ATTRIBUTION.test(line(i))) {
      while (end < lines.length && line(end) === "") end++;
      found.push(line(end).startsWith(">") ? { kind: "reply", names: line(i), start } : null);
    } else if (line(i) === FORWARD_SEPARATOR) {
      while (FORWARD_HEADER.test(lines[end]?.value ?? "")) end++;
      const headers = lines.slice(i + 1, end).map(({ value }) => value);
      found.push(headers.length > 0 && line(end) === "" ? { kind: "forward", names: headers.join("\n"), start } : null);
    } else found.push(null);
  }
  return found;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes", "noscript"]);

interface HtmlBoundary extends Boundary {
  /** Not inside another element, except html and body. */
  top: boolean;
  /** The end of the html or body tag around the message. */
  bodyStart: number;
}

/**
 * The places in the HTML that have the structure that this server writes. Attribute
 * order, quotes and white space may differ. null: the HTML is broken.
 */
function htmlBoundaries(html: string): HtmlBoundary[] | null {
  const found: HtmlBoundary[] = [];
  const open: string[] = [];
  const count = new Map<string, number>();
  let bodyStart = 0;
  let at = 0;
  while ((at = html.indexOf("<", at)) !== -1) {
    if (html.startsWith("<!--", at)) {
      const end = html.indexOf("-->", at + 4);
      if (end === -1) return null;
      at = end + 3;
      continue;
    }
    const name = /^<\/?([a-z][a-z0-9:-]*)/i.exec(html.slice(at, at + 60))?.[1].toLowerCase();
    if (!name && !/^<[!/?]/.test(html.slice(at, at + 2))) { at++; continue; }
    let end = at + 1;
    for (let quote = ""; end < html.length && (quote || html[end] !== ">"); end++) {
      if (quote) { if (html[end] === quote) quote = ""; } else if ((html[end] === '"' || html[end] === "'") && /=\s{0,5}$/.test(html.slice(end - 6, end))) quote = html[end];
    }
    if (end >= html.length) return null;
    end++;
    if (!name) { at = end; continue; }
    const tag = html.slice(at, end);
    if (tag[1] === "/") {
      // Close all that is open in it. A tag that closes nothing is ignored, as browsers do.
      if (count.get(name)) for (let last; last !== name;) { last = open.pop()!; count.set(last, count.get(last)! - 1); }
    } else {
      if (name === "div") {
        const boundary = boundaryAt(html, tag, at, end);
        if (boundary) found.push({ ...boundary, bodyStart, top: open.every((element) => element === "html" || element === "body") });
      }
      if (name === "html" || name === "body") bodyStart = end;
      if (RAW.has(name)) {
        const close = matchAt(new RegExp(`</${name}\\b`, "gi"), html, end);
        if (!close) return null;
        at = close.index;
        open.push(name);
        count.set(name, (count.get(name) ?? 0) + 1);
        continue;
      }
      if (!VOID.has(name)) { open.push(name); count.set(name, (count.get(name) ?? 0) + 1); }
    }
    at = end;
  }
  return found;
}

function matchAt(pattern: RegExp, value: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(value);
}

function boundaryAt(html: string, tag: string, at: number, end: number): Boundary | null {
  const before = html.slice(Math.max(0, at - 60), at).match(/(?:\s{0,5}<br\s{0,3}\/?>){2}\s{0,5}$/i)?.[0].length ?? 0;
  const start = at - before;
  const style = tag.match(/\sstyle\s*=\s*("[^"]*"|'[^']*')/i)?.[1].slice(1, -1).replace(/\s|;/g, "").toLowerCase();
  if (style && /^color:(#666|#666666|rgb\(102,102,102\))$/.test(style)) {
    const line = matchAt(/\s*(On [^\r\n]{1,2000}? wrote:)\s*<\/div>\s*<blockquote\s[^<>]{0,500}>/iy, html, end);
    if (!line || !/\stype\s*=\s*["']?cite\b/i.test(line[0].slice(line[0].toLowerCase().lastIndexOf("<blockquote")))) return null;
    return { kind: "reply", names: line[1], start };
  }
  if (!/^<div\s*>$/i.test(tag)) return null;
  const head = matchAt(new RegExp(`\\s*${FORWARD_SEPARATOR}\\s*<br\\s*/?>`, "iy"), html, end);
  if (!head) return null;
  const headers: string[] = [];
  const pattern = /\s*<(b|strong)>(From|Date|Subject|To|Cc):<\/\1>([^<]*)<br\s*\/?>/iy;
  let next = end + head[0].length;
  for (let match; (match = matchAt(pattern, html, next)); next += match[0].length) headers.push(`${match[2]}: ${oneSpace(decodeHtml(match[3]))}`);
  return headers.length > 0 && matchAt(/\s*<\/div>\s*<br\s*\/?>\s*<div\b/iy, html, next) ? { kind: "forward", names: headers.join("\n"), start } : null;
}

/** true: the HTML names the same message as the text. */
function sameNames(kind: Boundary["kind"], inHtml: string, inText: string): boolean {
  if (kind === "forward") return inHtml === inText.split("\n").map((line) => line.replace(FORWARD_HEADER, (_all, key, value) => `${key}: ${oneSpace(value)}`)).join("\n");
  // Drafts from before the sender name was escaped have it as it is.
  const unescaped = inText.replace(/ <([^<>]*)> wrote:$/, " &lt;$1&gt; wrote:");
  return (!inHtml.includes("<") && oneSpace(decodeHtml(inHtml)) === oneSpace(inText)) || oneSpace(inHtml) === oneSpace(unescaped);
}

/** The lines of text that the HTML shows. */
function htmlLines(html: string): string {
  return decodeHtml(html.replace(/<(?:br|\/?(?:div|p|li|h[1-6]|tr|td|pre|blockquote))\b[^<>]*>/gi, "\n").replace(/<[^<>]*>/g, ""));
}

export type Quote =
  | { kind: "none" }
  | { kind: "unclear"; reason: "unreadable" | "parts" | "quote" }
  /** `head` is the start of the HTML document, if there is one. `message` is the HTML that the edit replaces. */
  | { kind: "reply" | "forward"; names: string; text: string; html: string; head: string; message: string };

export function findQuote(draft: any, body: DraftBody = readDraftBody(draft)): Quote {
  if (!body.readable) return { kind: "unclear", reason: "unreadable" };
  if (!body.single) return { kind: "unclear", reason: "parts" };
  const text = body.text ?? "";
  const html = body.html ?? "";
  const quote = text ? matchQuote(text, html) : null;
  if (quote) return quote;

  const signs = draft.inReplyTo?.length > 0 || draft.references?.length > 0
    || [text, html, htmlLines(html)].some((value) => QUOTE_SIGNS.test(value) || textBoundaries(value).length > 0);
  return signs ? { kind: "unclear", reason: "quote" } : { kind: "none" };
}

function matchQuote(text: string, html: string): Quote | null {
  const [first, ...others] = textBoundaries(text);
  if (!first) return null;
  // Each line of a quoted reply begins with ">". A forwarded text does not have that, so it
  // can have boundaries of its own, and only the HTML can show that they are inside.
  if (others.length > 0 && (first.kind === "reply" || !html)) return null;
  const kept = text.slice(first.start);
  if (!html) return { ...first, text: kept, html: textQuoteAsHtml(first, kept), head: "", message: "" };

  const inHtml = htmlBoundaries(html);
  if (!inHtml?.length) return null;
  const [outer, ...inner] = inHtml;
  if (!outer.top || inner.some((boundary) => boundary.top)) return null;
  if (outer.kind !== first.kind || !sameNames(first.kind, outer.names, first.names)) return null;
  const message = html.slice(outer.bodyStart, outer.start);
  if (textBoundaries(htmlLines(message)).length > 0 || /\btype\s*=\s*["']?cite|gmail_quote|moz-cite/i.test(message)) return null;
  return { kind: first.kind, names: first.names, text: kept, html: html.slice(outer.start), head: html.slice(0, outer.bodyStart), message };
}

/** For a draft that has only plain text. */
function textQuoteAsHtml({ kind, names }: Boundary, kept: string): string {
  const rest = kept.slice(kept.indexOf(names) + names.length).trimStart();
  if (kind === "reply") return replyQuoteHtml(names, quotedPre(rest));
  const headers = names.split("\n").map((line) => line.match(FORWARD_HEADER)!.slice(1, 3) as [string, string]);
  return forwardBlock(headers, "", plainDiv(rest)).html;
}

/** What the new message no longer has. `rich` is the new formatted message, if there is one. */
export function editWarnings(options: { body: DraftBody; quote: Quote; newHtml: string; rich: "markdown" | "html" | null }): string[] {
  const { body, quote, newHtml, rich } = options;
  const html = body.html ?? "";
  const oldMessage = ("message" in quote ? quote.message : html).replace(PLAIN_WRAPPER, "<div>");
  const warnings: string[] = [];
  if (rich === null && (FORMATTING.test(oldMessage) || OWN_STYLES.test(oldMessage))) {
    warnings.push("Warning: the old message had formatting, and the new one has none. Pass markdownBody or htmlBody to have it again.");
  } else if (rich === "markdown" && OWN_STYLES.test(oldMessage)) {
    warnings.push("Warning: the old message had styles of its own, such as colors or fonts. The new one does not have them.");
  }
  const pictures = new Set([...html.matchAll(/\bcid:([^"'\s>)]+)/gi)].map((match) => match[1]));
  const lost = [...pictures].filter((cid) => !newHtml.includes(`cid:${cid}`)).length;
  if (lost > 0) warnings.push(`Warning: ${lost} picture(s) of the old text are no longer in the text. They are still attached to the draft.`);
  if (body.looseMedia > 0) {
    warnings.push(`Warning: ${body.looseMedia} picture(s) or other media stood between or after the text. They are still attached to the draft, but their place in the message can be different.`);
  }
  return warnings;
}
