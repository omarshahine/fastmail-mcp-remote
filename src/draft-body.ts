/**
 * The body of a draft, for `update_draft`: where the user's message ends and the
 * quoted or forwarded message begins, and if the body can be written again.
 *
 * `update_draft` deletes the old draft, so this module fails closed. A place counts
 * as the boundary only if `reply_to_email` or `forward_email` wrote it, if it is the
 * only one, and if the plain text and the HTML name the same message there. "none"
 * needs a complete body without any sign of a quote, a forward or a reply, in any
 * language. All else is "unclear", and then the caller must not edit.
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
const QUOTE_SIGNS = /<blockquote|^[ \t]*[>\u203a\u00bb\uff1e]|\btype\s*=\s*["']?cite|\b(?:class|id)\s*=\s*["']?[^"'<>]{0,200}(?:quote|cite|rplyfwd)|\bwrote:[ \t]*(?:<|$)/im;
/**
 * The subject of a reply or a forward: English, German, French, Spanish, Portuguese,
 * Italian, Dutch, the Nordic languages, Polish, Czech, Turkish, Chinese and others.
 */
const SUBJECT_PREFIX = /^\s*(?:\[[^\]]*\]\s*)?(?:re|fwd?|aw|antw|wg|tr|rv|enc|res|rif|r|i|sv|vs|vb|vl|doorst|odp|pd|ynt|ilt|\u0130lt|\u56de\u590d|\u56de\u8986|\u7b54\u590d|\u8f6c\u53d1|\u8f49\u5bc4|\u8f49\u767c)(?:\s*\[\d+\])?\s*[:\uff1a]/iu;
/** "---- Any words" or the long line of Outlook. The end is checked alone, so that a long line stays fast. */
const DASHED_START = /^[-\u2013\u2014_=]{3,}\s*[^\s\u2013\u2014_=-]|^[-_=]{20,}$/;
const DASHED_BOTH = [/^[-\u2013\u2014_=]{2,}\s*[^\s\u2013\u2014_=-]/, /[-\u2013\u2014_=]{2}$/];
const SALUTATION = /^(?:dear|hi|hello|hey|good (?:morning|afternoon|evening))\b/i;
const HEADER_LINE = /^[*_]{0,2}\p{L}[\p{L}\p{M} .'-]{0,30}[*_]{0,2}\s?[:\uff1a](?!\/\/)[*_]{0,2}\s*\S/u;
const ADDRESS_OR_DATE = /\S@\S|\b\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\b|(?:^|\D)(?:19|20)\d\d(?:\D|$)|\b\d{1,2}[:.]\d{2}\b/;

/**
 * Signs in the form of the text, for a quote or a forward in a language that is not
 * known here. A normal message can have them too. Then the caller must say that the
 * complete text can go, and nothing is lost.
 */
function looksForwarded(text: string): boolean {
  const lines = text.split(/\r\n|\n|\r/).map((line, at) => ({ value: line.trim(), at })).filter((line) => line.value);
  const isHeader = (i: number) => HEADER_LINE.test(lines[i]?.value ?? "");
  return lines.some(({ value, at }, i) => {
    if (DASHED_START.test(value) || DASHED_BOTH.every((pattern) => pattern.test(value))) return true;
    const next = lines[i + 1];
    if (!next) return false;
    // Two header lines without an empty line between them, or three.
    if (isHeader(i) && isHeader(i + 1) && (next.at === at + 1 || isHeader(i + 2))
      && ADDRESS_OR_DATE.test([value, next.value, isHeader(i + 2) ? lines[i + 2].value : ""].join("\n"))) return true;
    // A heading, and then the text that it names. "Please bring:" and "Forwarded message:"
    // in a language that is not known here have the same form, also before a list.
    return /[:\uff1a][*_]{0,2}$/.test(value) && !(i === 0 && SALUTATION.test(value));
  });
}

/** The headings of a forward that are known here, without dashes. */
const FORWARD_HEADING = new RegExp(`^[*_]{0,2}(?:${[
  "(?:begin )?forwarded message", "original message", "(?:anfang der )?weitergeleiteten? nachricht", "urspr\u00fcngliche nachricht",
  "(?:d\u00e9but du )?message (?:transf\u00e9r\u00e9|r\u00e9exp\u00e9di\u00e9|d'origine)", "(?:inicio del )?mensaje (?:reenviado|original)",
  "(?:in\u00edcio da )?mensagem (?:reencaminhada|encaminhada|original)", "(?:inizio )?messaggio (?:inoltrato|originale)",
  "(?:begin )?doorgestuurd bericht", "oorspronkelijk bericht", "videresendt? (?:melding|meddelelse)", "vidarebefordrat meddelande",
].join("|")})[*_]{0,2}\\s?[:\uff1a][*_]{0,2}$`, "iu");
/** "Am 03.03.2026 schrieb Sam Lee:", with a number for the date or an address, as other programs write it. */
const FOREIGN_ATTRIBUTION = [/[:\uff1a]$/, /\d|\S@\S/, /(?<!\p{L})(?:schrieb|a \u00e9crit|escribi\u00f3|escreveu|ha scritto|schreef|skrev|napisa\u0142\(?a?\)?)(?!\p{L})/iu];
const DASHED_HEADING = /^[-\u2013\u2014_]{4,}\s*[^\s\u2013\u2014_=-]/;
/** The names of header lines in the languages of SUBJECT_PREFIX. */
const label = (names: string) => new RegExp(`^[*_]{0,2}(?:${names})[*_]{0,2}\\s?[:\uff1a]`, "iu");
const SENDER_LINE = label("from|von|de|da|van|fra|fr\u00e5n|od|kimden|l\u00e4hett\u00e4j\u00e4|odes\u00edlatel|\u043e\u0442|\u53d1\u4ef6\u4eba|\u5bc4\u4ef6\u8005|\u5dee\u51fa\u4eba");
const SUBJECT_LINE = label("subject|betreff|objet|asunto|assunto|oggetto|onderwerp|emne|\u00e4mne|aihe|temat|p\u0159edm\u011bt|konu|\u0442\u0435\u043c\u0430|\u4e3b\u9898|\u4e3b\u65e8|\u4ef6\u540d");
const DATE_LINE = label("date|sent|datum|gesendet|envoy\u00e9|fecha|enviado(?: el)?|data|enviada(?: em)?|inviato|verzonden|dato|sendt|skickat|p\u00e4iv\u00e4m\u00e4\u00e4r\u00e4|l\u00e4hetetty|wys\u0142ano|odesl\u00e1no|tarih|\u0434\u0430\u0442\u0430|\u65e5\u671f|\u53d1\u9001\u65f6\u95f4|\u65e5\u6642|\u65e5\u4ed8");

/**
 * Only the signs that a normal note does not have. "Please bring:" with a list, an address
 * below "My address:" or a signature with "Phone:" and "Email:" is no sign here.
 */
function hasForwardHeading(text: string): boolean {
  let block = { sender: false, address: false, subject: false, date: false };
  for (const value of text.split(/\r\n|\n|\r/).map((line) => line.trim()).filter(Boolean)) {
    if (DASHED_HEADING.test(value) || FORWARD_HEADING.test(value) || FOREIGN_ATTRIBUTION.every((pattern) => pattern.test(value))) return true;
    if (!HEADER_LINE.test(value)) { block = { sender: false, address: false, subject: false, date: false }; continue; }
    // "From: 10:00" is the time of a meeting, and "From: Berlin" with a date is a trip.
    if (SENDER_LINE.test(value) && !/^[^:\uff1a]*[:\uff1a][*_\s]*\d/.test(value)) { block.sender = true; block.address ||= /\S@\S/.test(value); }
    block.subject ||= SUBJECT_LINE.test(value);
    block.date ||= DATE_LINE.test(value);
    if (block.sender && (block.subject || (block.address && block.date))) return true;
  }
  return false;
}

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

/** A name in a `cid:` address, as it is and decoded. */
function cidNames(cid: string): string[] {
  try { return [cid, decodeURIComponent(cid)]; } catch { return [cid]; }
}

/** All names after "cid:" in the HTML, also in links and text. */
export function namedPictures(html: string): Set<string> {
  // End names at markup boundaries while preserving encoded less-than signs in names.
  return new Set([...decodeHtml(html.replaceAll("<", " ")).matchAll(/\bcid:([^"'\s>)]+)/gi)].flatMap(([, cid]) => cidNames(cid)));
}

/** The names of the pictures that an `<img src="cid:...">` in the shown HTML displays. */
export function displayedPictures(html: string): Set<string> {
  const found = new Set<string>();
  readHtml(html, found);
  return found;
}

/** The first one of two attributes with the same name counts, as in browsers. */
function attributesOf(tag: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, name, value] of tag.replace(/^<[^\s/>]+/, "").replace(/>$/, "").matchAll(/([^\s"'<>/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'][^\s]*))?/g)) {
    if (!found.has(name.toLowerCase())) found.set(name.toLowerCase(), decodeHtml((value ?? "").replace(/^(["'])([^]*)\1$/, "$2")).trim());
  }
  return found;
}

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
  /** Pictures and other media that stand in the message by themselves, and that no `<img>` of the HTML displays. */
  looseMedia: number;
}

export function readDraftBody(draft: any): DraftBody {
  const lists: any[][] = [draft.textBody ?? [], draft.htmlBody ?? []];
  const texts = lists.map((list) => list.filter((part) => !isMedia(part)));
  const find = (type: string) => texts.flat().find((part) => isType(part, type));
  const read = (part: any): string | undefined => part && draft.bodyValues?.[part.partId]?.value;
  const html = read(find("text/html"));
  const shown = displayedPictures(html ?? "");
  const partIds = (type: string) => new Set(texts.flat().filter((part) => isType(part, type)).map((part) => part.partId));
  const media = new Map(lists.flat().filter(isMedia).map((part) => [part.partId ?? part.blobId, part]));
  return {
    text: read(find("text/plain")),
    html,
    readable: texts.flat().every((part) => (isType(part, "text/plain") || isType(part, "text/html")) && isReadable(draft, part)),
    single: texts.every((list) => list.length <= 1) && partIds("text/plain").size <= 1 && partIds("text/html").size <= 1,
    looseMedia: [...media.values()].filter((part) => !part.cid || !shown.has(part.cid)).length,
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

interface TextBoundary extends Boundary {
  /** Where the quoted or forwarded text begins, after the attribution or the header lines. */
  bodyAt: number;
}

/** Every line at the top level that could begin a quote. null: not in the form that this server writes. */
function textBoundaries(text: string): (TextBoundary | null)[] {
  const lines: { value: string; start: number }[] = [];
  let at = 0;
  for (const value of text.split(/\r\n|\n|\r/)) {
    lines.push({ value, start: at });
    at += value.length;
    at += text.startsWith("\r\n", at) ? 2 : 1;
  }
  const line = (i: number) => lines[i]?.value.trim() ?? "";
  const found: (TextBoundary | null)[] = [];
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
      found.push(line(end).startsWith(">") ? { kind: "reply", names: line(i), start, bodyAt: lines[end].start } : null);
    } else if (line(i) === FORWARD_SEPARATOR) {
      while (FORWARD_HEADER.test(lines[end]?.value ?? "")) end++;
      const headers = lines.slice(i + 1, end).map(({ value }) => value);
      found.push(headers.length > 0 && line(end) === "" ? { kind: "forward", names: headers.join("\n"), start, bodyAt: lines[end + 1]?.start ?? text.length } : null);
    } else found.push(null);
  }
  return found;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes"]);
/** Elements that begin a new line. */
const BLOCK = new Set(["address", "article", "blockquote", "center", "dd", "div", "dl", "dt", "fieldset", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "ol", "p", "pre", "section", "table", "tr", "ul"]);

interface HtmlBoundary extends Boundary {
  /** Not inside another element, except html and body. */
  top: boolean;
  /** The end of the html or body tag around the message. */
  bodyStart: number;
}

/**
 * Reads the HTML one time. `boundaries`: the places that have the structure that this
 * server writes; attribute order, quotes and white space may differ. `text`: the lines
 * that the HTML shows, with "> " before each line in a blockquote, as in plain text.
 * `pictures` gets the names of the pictures that an `<img>` displays. null: the HTML is broken.
 */
function readHtml(html: string, pictures = new Set<string>()): { boundaries: HtmlBoundary[]; text: string } | null {
  const found: HtmlBoundary[] = [];
  const open: string[] = [];
  const pre: number[] = [];
  const lines: string[] = [""];
  const newLine = () => { if (lines[lines.length - 1]) lines.push(""); };
  const show = (value: string) => {
    const quoted = (count.get("blockquote") ?? 0) > 0 ? "> " : "";
    const parts = decodeHtml(pre.length > 0 ? value : value.replace(/\s+/g, " ")).split(pre.length > 0 ? /\r\n|\n|\r/ : /(?!)/);
    parts.forEach((part, i) => {
      if (i > 0) lines.push("");
      if (part.trim() || lines[lines.length - 1]) lines[lines.length - 1] += (lines[lines.length - 1] ? "" : quoted) + part;
    });
  };
  const count = new Map<string, number>();
  // Only their own end tag closes these, and a browser may show nothing of them.
  const hidden = { template: 0, noscript: 0 };
  let bodyStart = 0;
  let shownTo = 0;
  let at = 0;
  while ((at = html.indexOf("<", at)) !== -1) {
    if (html.startsWith("<!--", at)) {
      show(html.slice(shownTo, at));
      const end = matchAt(/<!---?>|-->|--!>/g, html, at);
      if (!end) return null;
      shownTo = at = end.index + end[0].length;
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
    show(html.slice(shownTo, at));
    shownTo = end;
    if (!name) { at = end; continue; }
    if (name === "br") lines.push("");
    else if (BLOCK.has(name)) newLine();
    else if (name === "td" || name === "th") show(" ");
    const tag = html.slice(at, end);
    if (name === "template" || name === "noscript") hidden[name] = Math.max(0, hidden[name] + (tag[1] === "/" ? -1 : 1));
    if (tag[1] === "/") {
      // Close all that is open in it. A tag that closes nothing is ignored, as browsers do.
      if (count.get(name)) for (let last; last !== name;) {
        last = open.pop()!;
        count.set(last, count.get(last)! - 1);
        if (pre[pre.length - 1] === open.length) pre.pop();
      }
    } else {
      if (name === "div") {
        const boundary = boundaryAt(html, tag, at, end);
        if (boundary) found.push({ ...boundary, bodyStart, top: open.every((element) => element === "html" || element === "body") });
      }
      if (name === "html" || name === "body") bodyStart = end;
      if (name === "img" && !hidden.template && !hidden.noscript) {
        const source = attributesOf(tag).get("src") ?? "";
        if (/^cid:/i.test(source)) for (const cid of cidNames(source.slice(4))) pictures.add(cid);
      }
      if (RAW.has(name)) {
        const close = matchAt(new RegExp(`</${name}\\b`, "gi"), html, end);
        if (!close) return null;
        // These show their text.
        if (name === "xmp" || name === "textarea") { pre.push(open.length); show(html.slice(end, close.index)); pre.pop(); }
        shownTo = at = close.index;
        open.push(name);
        count.set(name, (count.get(name) ?? 0) + 1);
        continue;
      }
      if (name === "pre" || /\sstyle\s*=[^>]*white-space\s*:\s*(?:pre|break-spaces)/i.test(tag)) pre.push(open.length);
      if (name === "li") show("- ");
      if (!VOID.has(name)) { open.push(name); count.set(name, (count.get(name) ?? 0) + 1); }
    }
    at = end;
  }
  show(html.slice(shownTo));
  return { boundaries: found, text: lines.join("\n") };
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

/** How many lines at the top level have the heading of this server. In a forward, the forwarded email can have more. */
function ownHeadings(text: string): number {
  return text.split(/\r\n|\n|\r/).filter((line) => line.trim() === FORWARD_SEPARATOR || ATTRIBUTION.test(line.trim())).length;
}

export type Quote =
  | { kind: "none" }
  | { kind: "unclear"; reason: "unreadable" | "parts" | "quote" }
  /**
   * `head` is the start of the HTML document, if there is one. `message` is the HTML that
   * the edit replaces, and `messageText` the plain text.
   */
  | { kind: "reply" | "forward"; text: string; html: string; head: string; message: string; messageText: string };

/**
 * true: this part of a draft, in both bodies, has a sign of a quote or a forward. An edit
 * replaces only a part without one, before a quote of this server or in a draft without it.
 *
 * "strict", for a draft without a quote: also a form that a normal text can have. The caller
 * can go on with `excludeQuote`. "strong", for the note above a quote: `excludeQuote` would
 * remove the quote, so only signs that a normal note does not have. The answer returns the
 * complete old note, for a case that these miss.
 */
function hasQuoteSigns(text: string, html: string, mode: "strict" | "strong"): boolean {
  const inForm = (value: string) => hasForwardHeading(value) || (mode === "strict" && looksForwarded(value));
  const shown = readHtml(html);
  return !shown || QUOTE_SIGNS.test(html)
    || [text, shown.text].some((value) => QUOTE_SIGNS.test(value) || textBoundaries(value).length > 0 || inForm(value));
}

export function findQuote(draft: any, body: DraftBody = readDraftBody(draft)): Quote {
  if (!body.readable) return { kind: "unclear", reason: "unreadable" };
  if (!body.single) return { kind: "unclear", reason: "parts" };
  const text = body.text ?? "";
  const html = body.html ?? "";
  const quote = text ? matchQuote(text, html) : null;
  if (quote) return hasQuoteSigns(quote.messageText, quote.message, "strong") ? { kind: "unclear", reason: "quote" } : quote;

  const signs = draft.inReplyTo?.length > 0 || draft.references?.length > 0 || SUBJECT_PREFIX.test(draft.subject ?? "") || hasQuoteSigns(text, html, "strict");
  return signs ? { kind: "unclear", reason: "quote" } : { kind: "none" };
}

function matchQuote(text: string, html: string): Exclude<Quote, { kind: "none" | "unclear" }> | null {
  const [first, ...others] = textBoundaries(text);
  if (!first) return null;
  // Each line of a quoted reply begins with ">". A forwarded text does not have that, so it
  // can have boundaries of its own, and only the HTML can show that they are inside.
  if (others.length > 0 && (first.kind === "reply" || !html)) return null;
  const kept = text.slice(first.start);
  const messageText = text.slice(0, first.start);
  if (!html) return { kind: first.kind, text: kept, html: textQuoteAsHtml(first, text.slice(first.bodyAt)), head: "", message: "", messageText };
  const shown = readHtml(html);
  if (!shown) return null;

  // A heading that the user copied into one of the two bodies is one more there.
  if (first.kind === "reply" ? textBoundaries(shown.text).length !== 1 : ownHeadings(text) !== ownHeadings(shown.text)) return null;
  if (others.some((other) => other?.names === first.names)) return null;
  const [outer, ...inner] = shown.boundaries;
  if (!outer?.top || inner.some((boundary) => boundary.top)) return null;
  if (outer.kind !== first.kind || !sameNames(first.kind, outer.names, first.names)) return null;
  return { kind: first.kind, text: kept, html: html.slice(outer.start), head: html.slice(0, outer.bodyStart), message: html.slice(outer.bodyStart, outer.start), messageText };
}

/** For a draft that has only plain text. */
function textQuoteAsHtml({ kind, names }: Boundary, rest: string): string {
  if (kind === "reply") return replyQuoteHtml(names, quotedPre(rest));
  const headers = names.split("\n").map((line) => line.match(FORWARD_HEADER)!.slice(1, 3) as [string, string]);
  return forwardBlock(headers, "", plainDiv(rest)).html;
}

/** Only line ends, and white space before them, may differ. */
const sameText = (a: string, b: string) => {
  const lines = (value: string) => value.split(/\r\n|\n|\r/).map((line) => line.trimEnd()).join("\n").trimEnd();
  return lines(a) === lines(b);
};

/**
 * The complete text that an edit replaces, so that the caller can put it back when the
 * rules above miss something: the plain text and the text that the HTML shows. One of
 * the two is enough only if both are the same.
 */
export function replacedTexts(draft: any, keptQuote: Quote | null): string[] {
  // As a number, a no-break space is not taken for a normal one.
  const visible = (html: string) => (readHtml(html.replace(/\u00a0|&nbsp;/gi, "&#160;"))?.text ?? html).trimEnd();
  const parts = [...new Map([...(draft.textBody ?? []), ...(draft.htmlBody ?? [])].filter((part) => !isMedia(part)).map((part) => [part.partId, part])).values()];
  const value = (part: any): string => draft.bodyValues?.[part.partId]?.value ?? "";
  const kept = keptQuote && "message" in keptQuote;
  const plain = kept ? [keptQuote.messageText] : parts.filter((part) => !isType(part, "text/html")).map(value);
  const html = kept ? [visible(keptQuote.message)] : parts.filter((part) => isType(part, "text/html")).map((part) => visible(value(part)));
  const all = plain.length === 1 && html.length === 1 && sameText(plain[0], html[0]) ? plain : [...plain, ...html];
  return all.filter((text) => text.trim());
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
    warnings.push("Warning: the old message had styles of its own, such as colors or fonts. Markdown does not bring them back.");
  }
  const kept = namedPictures(newHtml);
  if ([...namedPictures(html)].some((cid) => !kept.has(cid))) {
    warnings.push("Warning: pictures or files that the old HTML named are no longer in the text. Those that the draft had are still attached to it.");
  }
  if (body.looseMedia > 0) {
    warnings.push(`Warning: ${body.looseMedia} picture(s) or other media stood outside the text. They are still attached to the draft, but their place in the message can be different.`);
  }
  return warnings;
}
