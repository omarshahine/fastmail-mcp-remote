/** Local basename only. Received filenames are data, never shell source. */
export function attachmentFilename(name: string | undefined): string {
  const basename = (name ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = basename.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").trim().slice(0, 255);
  const reservedDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(cleaned);
  return !cleaned || /^\.+$/.test(cleaned) || reservedDevice ? "attachment" : cleaned;
}
