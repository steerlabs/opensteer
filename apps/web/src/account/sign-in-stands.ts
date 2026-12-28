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
 * Whether nobody ended the sign-in this browser holds, though the computer that answers doesn't
 * admit it: Opensteer switched to that one. The app then goes through the website by itself. In
 * every other case the person signs in, and also where no answer came for a minute: until then the
 * computer may only just be starting, and the app goes on asking.
 */
export async function signInStands(): Promise<boolean> {
  if (Date.now() - (left()?.at ?? 0) < oncePerMs) return false;
  const { origin } = window.location;
  const until = Date.now() + answersWithinMs;
  for (let wait = 500; ; wait = Math.min(wait * 2, 4_000)) {
    // Somebody looks at an empty screen meanwhile.
    const stands = await askSignInStands({
      fetch: (url, init) => fetch(url, init),
      origin,
      timeoutMs: 4_000,
    });
    if (stands !== null) return stands;
    if (Date.now() + wait >= until) return false;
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
