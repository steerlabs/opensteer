import { askSignInStands } from "@opensteer/client/auth";
import { AgentConnectionAuthorizationTargetSchema } from "@opensteer/protocol";

/** Where this tab was, and when, as it left to be signed in; the website opens the start page. */
const leftKey = "opensteer.left-to-sign-in";
/** One that comes back sooner without a sign-in doesn't leave by itself again. */
const oncePerMs = 60_000;
/** A computer that Opensteer has just switched to, or that updates, answers well within this. */
const answersWithinMs = 60_000;

/** Only the two identifiers belong on the way back from an agent's sign-in. */
export function agentSignInTarget() {
  if (window.location.pathname !== "/mcp-authorization") return null;
  const search = new URLSearchParams(window.location.search);
  const target = AgentConnectionAuthorizationTargetSchema.safeParse({
    requestId: search.get("request"),
    deploymentId: search.get("deploymentId"),
  });
  return target.success ? target.data : null;
}

const agentAttempt = (id: string) => `opensteer.agent-sign-in.${id}`;

function leftForAgent(): boolean {
  const target = agentSignInTarget();
  if (!target) return false;
  try {
    return window.sessionStorage.getItem(agentAttempt(target.requestId)) !== null;
  } catch {
    return true;
  }
}

/** One check when the person presses Sign in here. */
export function checkSignInOnce() {
  return askSignInStands({
    fetch: (url, init) => fetch(url, init),
    origin: window.location.origin,
    timeoutMs: 4_000,
  });
}

function left(): {
  readonly at: number;
  readonly place: string;
  readonly firstTaskFor?: string;
} | null {
  try {
    const [at, place, firstTaskFor] = JSON.parse(
      window.sessionStorage.getItem(leftKey) ?? "[]",
    ) as unknown[];
    return typeof at === "number" && typeof place === "string"
      ? { at, place, ...(typeof firstTaskFor === "string" ? { firstTaskFor } : {}) }
      : null;
  } catch {
    return null;
  }
}

function keepLeft(at: number, place: string, firstTaskFor?: string): void {
  try {
    window.sessionStorage.setItem(
      leftKey,
      JSON.stringify(firstTaskFor ? [at, place, firstTaskFor] : [at, place]),
    );
  } catch {
    // Then it comes back to the start page.
  }
}

/**
 * How the sign-in stands that this browser holds, though the computer that answers doesn't admit
 * it. Where nobody ended it, Opensteer switched to that computer: the app `leaves` through the
 * website by itself, or, having done so just now, says that Opensteer `moved`. In every other case
 * the person signs in: it has `ended`, or no answer came for a minute and nobody knows (`unsure`).
 * Until then the computer may only just be starting, and the app goes on asking.
 */
export async function signInStands(): Promise<"leaves" | "moved" | "ended" | "unsure" | "review"> {
  // A second move comes first. Even after a long sign-in, a request never leaves twice by itself.
  const stood =
    Date.now() - (left()?.at ?? 0) < oncePerMs ? "moved" : leftForAgent() ? "review" : "leaves";
  const until = Date.now() + answersWithinMs;
  for (let wait = 500; ; wait = Math.min(wait * 2, 4_000)) {
    // Somebody looks at an empty screen meanwhile.
    const stands = await checkSignInOnce();
    if (stands !== null) return stands ? stood : "ended";
    if (Date.now() + wait >= until) return "unsure";
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** A browser may restore this exact entry with a new Home session. Remember only the
 * draft key alongside the router's state, never a second copy of the words. */
export function firstTaskBelongsHere(key: string): boolean {
  if (!window.location.hash.startsWith("#job=")) return true;
  const { state } = window.history;
  if (state?.firstTaskFor) return state.firstTaskFor === key;
  window.history.replaceState({ ...state, firstTaskFor: key }, "");
  return true;
}

function keepPlace(path: string, hash: string): void {
  if (!hash.startsWith("#job=")) return keepLeft(Date.now(), path + hash);
  const key = window.history.state?.firstTaskFor;
  keepLeft(Date.now(), key ? path + hash : path, key);
}

export function leaveToSignIn(url: string): void {
  const { hash, pathname, search } = window.location;
  if (pathname === "/mcp-authorization") {
    const target = agentSignInTarget();
    if (!target) return;
    try {
      window.sessionStorage.setItem(agentAttempt(target.requestId), "1");
    } catch {
      // The website still signs the person in, but this tab cannot remember the request.
    }
    const query = new URLSearchParams({
      request: target.requestId,
      deploymentId: target.deploymentId,
    });
    keepLeft(Date.now(), `/mcp-authorization?${query}`);
  } else keepPlace(pathname + search, hash);
  window.location.replace(url);
}

/** End the tab's first task along with its session. Keep the route and the sign-in clock. */
export function forgetFirstTask(): void {
  const url = new URL(window.location.href);
  if (url.hash.startsWith("#job=")) {
    url.hash = "";
    const state = window.history.state;
    if (state?.firstTaskFor) delete state.firstTaskFor;
    window.history.replaceState(state, "", url);
  }
  const from = left();
  if (!from) return;
  const hash = from.place.indexOf("#");
  if (hash < 0 || !from.place.startsWith("#job=", hash)) return;
  try {
    window.sessionStorage.removeItem(leftKey);
  } catch {
    // Storage may be unavailable. Still try to write just the route.
  }
  keepLeft(from.at, from.place.slice(0, hash));
}

/** As the app starts: the tab is where it was, once. */
export function returnToPlace(): void {
  const from = left();
  if (!from) return;
  keepLeft(from.at, "");
  const { hash, pathname, search } = window.location;
  if (!/^\/(?!\/)/u.test(from.place) || `${pathname}${search}${hash}` !== "/") return;
  const at = from.place.indexOf("#");
  const job = at >= 0 && from.place.startsWith("#job=", at);
  const state = window.history.state;
  if (!job) window.history.replaceState(state, "", from.place);
  else if (from.firstTaskFor && Date.now() - from.at < oncePerMs)
    window.history.replaceState({ ...state, firstTaskFor: from.firstTaskFor }, "", from.place);
  else window.history.replaceState(state, "", from.place.slice(0, at));
}
