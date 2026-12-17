export const accountUnderstandsParameter = "understands";
/** One name per change, not per field. */
export const accountUnderstandings = ["canonical-personal", "one-opensteer"] as const;
/**
 * Declared only on the one request it changes: a Host reading its owner's profile, whose answer
 * then also carries the Account's email (`HostOwnerProfileSchema`).
 */
export const ownerEmailUnderstanding = "owner-email";
export type AccountUnderstanding =
  (typeof accountUnderstandings)[number] | typeof ownerEmailUnderstanding;

/** Names everything this build understands on a request to the Account. */
export function declareAccountUnderstanding(url: URL): URL {
  url.searchParams.delete(accountUnderstandsParameter);
  for (const name of accountUnderstandings) {
    url.searchParams.append(accountUnderstandsParameter, name);
  }
  return url;
}

/** Returns `path` with every understanding this build supports declared on its query string. */
export function accountPathWithUnderstanding(path: string): string {
  const url = declareAccountUnderstanding(new URL(path, "http://account.invalid"));
  return `${url.pathname}${url.search}`;
}

/** Whether the caller of `requestUrl` said it understands `name`. Unknown names are ignored. */
export function accountUnderstands(requestUrl: string, name: AccountUnderstanding): boolean {
  return new URL(requestUrl, "http://account.invalid").searchParams
    .getAll(accountUnderstandsParameter)
    .includes(name);
}
