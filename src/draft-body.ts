/**
 * What `update_draft` must know about the body of a draft before it replaces the
 * draft: where the user's message ends and the quoted or forwarded message begins.
 *
 * The quote always comes from the draft itself and never from the source email.
 * The user may have shortened it, and the source may be gone. If the place cannot
 * be found with certainty, the answer is "unclear" and the caller must not edit.
 */

export const FORWARD_SEPARATOR = "---------- Forwarded message ----------";
/** Exact prefixes that `forward_email` writes. */
const FORWARD_TEXT_MARKER = `\n\n${FORWARD_SEPARATOR}\n`;
const FORWARD_HTML_MARKER = `\n<br><br>\n<div>${FORWARD_SEPARATOR}<br>\n`;

const REPLY_QUOTE_OPEN = '<blockquote type="cite" style="margin: 10px 0 0 0; padding: 0 0 0 10px; border-left: 2px solid #ccc;">';
/** The same for `reply_to_email`. The attribution line has a limit, so that a search stays fast. */
const REPLY_TEXT_MARKER = /\n\nOn [^\n]{1,500} wrote:\n\n/;
const REPLY_HTML_MARKER = new RegExp(`\\n<br><br>\\n<div style="color: #666;">On [^\\n]{1,1000} wrote:</div>\\n${REPLY_QUOTE_OPEN}\\n`);

/** Signs of a quote or a forward that another mail program wrote. */
const QUOTE_SIGNS = /<blockquote[^>]{0,500}type=["']?cite|gmail_quote|-{4,}\s*(forwarded|original) message\s*-{4,}|begin forwarded message:/i;
/** In a reply, also these. In a new email they can be the user's own words. */
const REPLY_SIGNS = /<blockquote|^>|(^|>)\s*From:|wrote:\s*(<|$)/im;

const PLAIN_WRAPPER = /<div style="white-space: pre-wrap;">/g;
const FORMATTING = /<(a|b|strong|i|em|u|s|del|h[1-6]|ul|ol|table|blockquote|pre|code|img|hr)\b/i;
const OWN_STYLES = /<(font|style)\b|\s(style|bgcolor|color)=/i;

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The quote as HTML. `attribution` and `content` must already be HTML. */
export function replyQuoteHtml(attribution: string, content: string): string {
  return `
<br><br>
<div style="color: #666;">${attribution}</div>
${REPLY_QUOTE_OPEN}
${content}
</blockquote>`;
}

export interface DraftBody {
  text?: string;
  html?: string;
  /** false: the body has several texts, or a part could not be read completely. It cannot be written again unchanged. */
  complete: boolean;
}

export function readDraftBody(draft: any): DraftBody {
  const texts = (list: any[] | null | undefined) => (list ?? []).filter((part) => /^text\//i.test(part.type ?? ""));
  const lists = [texts(draft.textBody), texts(draft.htmlBody)];
  let complete = lists.every((list) => list.length <= 1);
  const join = (type: string) => {
    const parts = new Map(lists.flat().filter((part) => part.type.toLowerCase() === type).map((part) => [part.partId, part]));
    if (parts.size === 0) return undefined;
    return [...parts.keys()].map((id) => {
      const body = draft.bodyValues?.[id];
      if (typeof body?.value !== "string" || body.isTruncated || body.isEncodingProblem) complete = false;
      return body?.value ?? "";
    }).join("\n");
  };
  const text = join("text/plain");
  const html = join("text/html");
  return { text, html, complete };
}

export type Quote =
  | { kind: "none" }
  | { kind: "unclear" }
  | { kind: "reply" | "forward"; text: string; html: string };

/** The first marker in one part. A quoted email can have markers of its own, always after this one. */
function findMarker(value: string, forward: string, reply: RegExp): { kind: "reply" | "forward"; index: number } | null {
  const forwardAt = value.indexOf(forward);
  const replyAt = value.search(reply);
  if (forwardAt === -1 && replyAt === -1) return null;
  return replyAt === -1 || (forwardAt !== -1 && forwardAt < replyAt)
    ? { kind: "forward", index: forwardAt }
    : { kind: "reply", index: replyAt };
}

export function findQuote(draft: any, body: DraftBody = readDraftBody(draft)): Quote {
  const inText = body.text ? findMarker(body.text, FORWARD_TEXT_MARKER, REPLY_TEXT_MARKER) : null;
  const inHtml = body.html ? findMarker(body.html, FORWARD_HTML_MARKER, REPLY_HTML_MARKER) : null;

  if (!inText && !inHtml) {
    const all = `${body.text ?? ""}\n${body.html ?? ""}`;
    return { kind: QUOTE_SIGNS.test(all) || (draft.inReplyTo?.length > 0 && REPLY_SIGNS.test(all)) ? "unclear" : "none" };
  }
  if (!body.complete || !inText || (body.html ? inHtml?.kind !== inText.kind : false)) return { kind: "unclear" };

  const text = body.text!.slice(inText.index);
  return { kind: inText.kind, text, html: inHtml ? body.html!.slice(inHtml.index) : quoteTextAsHtml(inText.kind, text) };
}

/** For a draft that has only plain text. */
function quoteTextAsHtml(kind: "reply" | "forward", text: string): string {
  if (kind === "forward") {
    return `${FORWARD_HTML_MARKER}</div>\n<div style="white-space: pre-wrap;">${escapeHtml(text.slice(FORWARD_TEXT_MARKER.length))}</div>`;
  }
  const [attribution] = text.trimStart().split("\n", 1);
  const quoted = text.trimStart().slice(attribution.length).trimStart();
  return replyQuoteHtml(escapeHtml(attribution), `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(quoted)}</pre>`);
}

/** What the new message no longer has. `rich` is the new formatted message, if there is one. */
export function editWarnings(options: { body: DraftBody; quote: Quote; newHtml: string; rich: "markdown" | "html" | null }): string[] {
  const { body, quote, newHtml, rich } = options;
  const quoteHtml = "html" in quote ? quote.html : "";
  const html = body.html ?? "";
  const oldMessage = (quoteHtml && html.endsWith(quoteHtml) ? html.slice(0, -quoteHtml.length) : html).replace(PLAIN_WRAPPER, "<div>");
  const warnings: string[] = [];
  if (rich === null && (FORMATTING.test(oldMessage) || OWN_STYLES.test(oldMessage))) {
    warnings.push("Warning: the old message had formatting, and the new one has none. Pass markdownBody or htmlBody to have it again.");
  } else if (rich === "markdown" && OWN_STYLES.test(oldMessage)) {
    warnings.push("Warning: the old message had styles of its own, such as colors or fonts. The new one does not have them.");
  }
  const pictures = new Set([...html.matchAll(/\bcid:([^"'\s>)]+)/gi)].map((match) => match[1]));
  const lost = [...pictures].filter((cid) => !newHtml.includes(`cid:${cid}`)).length;
  if (lost > 0) warnings.push(`Warning: ${lost} picture(s) of the old text are no longer in the text. They are still attached to the draft.`);
  return warnings;
}
