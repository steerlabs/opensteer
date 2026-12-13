import { env } from "cloudflare:workers";

export function fetch(input: RequestInfo | URL, init?: RequestInit) {
  return (env as { PUBLIC_FETCH: Fetcher }).PUBLIC_FETCH.fetch(input, init);
}
