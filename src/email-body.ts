interface EmailBody {
  bodyValues?: Record<string, { value?: string }>;
  textBody?: { partId: string; type?: string }[];
  htmlBody?: { partId: string; type?: string }[];
}

/** JMAP's preferred body lists can contain a mix of HTML and plain text. */
export function bodyParts(email: EmailBody, representation: "textBody" | "htmlBody"): { type?: string; value: string }[] {
  return (email[representation] ?? []).flatMap(({ partId, type }) => {
    const value = email.bodyValues?.[partId]?.value;
    return typeof value === "string" && value.trim().length > 0 ? [{ type, value }] : [];
  });
}

/** Read every available body value in JMAP order, selecting one representation. */
export function bodyPartValues(email: EmailBody, representation: "textBody" | "htmlBody"): string[] {
  return bodyParts(email, representation).map(({ value }) => value);
}
