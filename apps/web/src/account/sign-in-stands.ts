import { askSignInStands } from "@opensteer/client/auth";

/** Where this tab was, and when, as it left to be signed in; the website opens the start page. */
const leftKey = "opensteer.left-to-sign-in";
/** One that comes back sooner without a sign-in doesn't leave by itself again. */
const oncePerMs = 60_000;
/** A computer that Opensteer has just switched to, or that updates, answers well within this. */
const answersWithinMs = 60_000;

function left(): { readonly at: number; readonly place: string } | null {
  try {
    const [at, place] = JSON.parse(window.sessionStorage.getItem(leftKey) ?? "[]") as unknown[];
    return typeof at === "number" && typeof place === "string" ? { at, place } : null;
  } catch {
    return null;
  }
}

function keepLeft(at: number, place: string): void {
  try {
    window.sessionStorage.setItem(leftKey, JSON.stringify([at, place]));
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
export async function signInStands(): Promise<"leaves" | "moved" | "ended" | "unsure"> {
  const stood = Date.now() - (left()?.at ?? 0) < oncePerMs ? "moved" : "leaves";
  const { origin } = window.location;
  const until = Date.now() + answersWithinMs;
  for (let wait = 500; ; wait = Math.min(wait * 2, 4_000)) {
    // Somebody looks at an empty screen meanwhile.
    const stands = await askSignInStands({
      fetch: (url, init) => fetch(url, init),
      origin,
      timeoutMs: 4_000,
    });
    if (stands !== null) return stands ? stood : "ended";
    if (Date.now() + wait >= until) return "unsure";
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

export function leaveToSignIn(url: string): void {
  const { hash, pathname, search } = window.location;
  keepLeft(Date.now(), `${pathname}${search}${hash}`);
  window.location.replace(url);
}

/** As the app starts: the tab is where it was, once. */
export function returnToPlace(): void {
  const from = left();
  if (!from) return;
  keepLeft(from.at, "");
  const { hash, pathname, search } = window.location;
  if (/^\/(?!\/)/u.test(from.place) && `${pathname}${search}${hash}` === "/")
    window.history.replaceState(window.history.state, "", from.place);
}
