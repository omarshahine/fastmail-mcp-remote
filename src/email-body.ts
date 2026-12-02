/** Read every available body part in JMAP order, selecting one representation. */
export function bodyPartValues(email: {
  bodyValues?: Record<string, { value?: string }>;
  textBody?: { partId: string }[];
  htmlBody?: { partId: string }[];
}, representation: "textBody" | "htmlBody"): string[] {
  return (email[representation] ?? [])
    .map(({ partId }) => email.bodyValues?.[partId]?.value)
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}
