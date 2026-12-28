/** Whether a browser asks for a page before anyone has opened it. */
export function isLoadedAhead(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): boolean {
  return ["sec-purpose", "purpose"].some((name) =>
    /\b(?:prefetch|prerender)\b/iu.test(String(headers[name] ?? "")),
  );
}
