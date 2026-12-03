const MAX_FILENAME_BYTES = 255;
const encoder = new TextEncoder();

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = "";
  for (const character of value) {
    bytes += encoder.encode(character).length;
    if (bytes > maxBytes) break;
    result += character;
  }
  return result;
}

/** Local basename only. Received filenames are data, never shell source. */
export function attachmentFilename(name: string | undefined): string {
  const basename = (name ?? "").split(/[\\/]/).pop() ?? "";
  const sanitized = basename.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").trim();
  const dot = sanitized.lastIndexOf(".");
  const extension = dot > 0 ? sanitized.slice(dot) : "";
  const extensionBytes = encoder.encode(extension).length;
  // If the extension alone exceeds the budget, keep a prefix of the full name.
  const cleaned =
    extension && extensionBytes < MAX_FILENAME_BYTES
      ? utf8Prefix(sanitized.slice(0, dot), MAX_FILENAME_BYTES - extensionBytes) + extension
      : utf8Prefix(sanitized, MAX_FILENAME_BYTES);
  const reservedDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(cleaned);
  return !cleaned || /^\.+$/.test(cleaned) || reservedDevice ? "attachment" : cleaned;
}
