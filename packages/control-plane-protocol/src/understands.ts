export const accountUnderstandsParameter = "understands";
/** One name per change, not per field. */
export const accountUnderstandings = ["canonical-personal", "one-opensteer"] as const;
export type AccountUnderstanding = (typeof accountUnderstandings)[number];

/** Names everything this build understands on a request to the Account. */
export function declareAccountUnderstanding(url: URL): URL {
  url.searchParams.delete(accountUnderstandsParameter);
  for (const name of accountUnderstandings) {
    url.searchParams.append(accountUnderstandsParameter, name);
  }
  return url;
}

/** Whether the caller of `requestUrl` said it understands `name`. Unknown names are ignored. */
export function accountUnderstands(requestUrl: string, name: AccountUnderstanding): boolean {
  return new URL(requestUrl, "http://account.invalid").searchParams
    .getAll(accountUnderstandsParameter)
    .includes(name);
}
