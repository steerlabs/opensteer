import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { SessionStandingSchema, sessionExchangePath } from "@opensteer/protocol";
import { HostResponseDeadline } from "../connections/host-response-deadline.js";
import { isHostsNo } from "./host-session-exchange.js";

/**
 * Asks an Opensteer whether nobody ended the sign-in this app holds, though that computer may not
 * admit it (`SessionStandingSchema`). Null without an answer, as while that computer is still
 * starting; an Opensteer that doesn't know the question says no. Only on a yes may an app sign in
 * again without asking the person.
 */
export async function askSignInStands(input: {
  readonly fetch: (input: string, init: RequestInit) => Promise<Response>;
  readonly origin: string;
  /** Held by the app itself; a browser sends its cookie. */
  readonly authorization?: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number;
}): Promise<boolean | null> {
  const deadline = new HostResponseDeadline(input.signal);
  deadline.reset(input.timeoutMs ?? 10_000);
  try {
    const response = await deadline.wait(
      input.fetch(new URL(sessionExchangePath, input.origin).href, {
        cache: "no-store",
        headers: {
          accept: "application/json",
          ...apiVersionHeaders(),
          ...(input.authorization ? { authorization: input.authorization } : {}),
        },
        redirect: "error",
        signal: deadline.controller.signal,
      }),
    );
    if (response.status >= 500 || response.status === 429) return null;
    if (response.status === 404)
      return (await deadline.wait(isHostsNo(response, deadline.controller.signal))) ? false : null;
    if (!response.ok) return false;
    return SessionStandingSchema.parse(await deadline.wait(response.json())).stands;
  } catch {
    return null;
  } finally {
    deadline.dispose();
  }
}
