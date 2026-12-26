import { browserHostAccess } from "../host/browser-host-access.js";

/**
 * The key of the computer this browser was last signed in at, as that computer proved it.
 *
 * Opensteer keeps its address when it switches to another computer, which has a key of its own and
 * can't read the sign-in this browser holds. Nobody signed out then, so the app asks the website by
 * itself who is signed in there: once, and only where the key is another one. After a sign-in that
 * ended at the same computer, or that the person ended in any tab here, the person signs in.
 *
 * Kept: the key while signed in, "" once the website was asked, and nothing after signing out.
 */
const key = "opensteer.signed-in-at";
/** Where this page itself was signed in, whatever another tab has recorded since. */
let here: string | null = null;
/** This page's one answer, for a screen that asks more than once; undefined until it asks. */
let answer: Promise<boolean> | null | undefined;

function keep(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Without storage the person signs in after a switch.
  }
}

export function rememberSignedInAt(computer: string): void {
  if (here === computer && answer === undefined) return;
  here = computer;
  answer = undefined;
  keep(computer);
}

export function forgetSignedInAt(): void {
  here = null;
  answer = undefined;
  keep(null);
}

/**
 * Whether this browser's sign-in ended because Opensteer switched computers; the computer that
 * answers now is asked for its key. Null at once when it can't be that.
 */
export function signedOutBySwitch(): Promise<boolean> | null {
  return answer === undefined ? (answer = ask()) : answer;
}

/** Where this tab was when it left to be signed in; the website brings it back to the start page. */
const placeKey = "opensteer.signed-in-at.place";

export function leaveToSignIn(url: string): void {
  const { hash, pathname, search } = window.location;
  try {
    window.sessionStorage.setItem(placeKey, `${pathname}${search}${hash}`);
  } catch {
    // Then it comes back to the start page.
  }
  window.location.replace(url);
}

/** As the app starts: the tab is where it was, once. */
export function returnToPlace(): void {
  try {
    const place = window.sessionStorage.getItem(placeKey);
    window.sessionStorage.removeItem(placeKey);
    const { hash, pathname, search } = window.location;
    if (place && /^\/(?!\/)/u.test(place) && `${pathname}${search}${hash}` === "/")
      window.history.replaceState(window.history.state, "", place);
  } catch {
    // It stays on the start page.
  }
}

function ask(): Promise<boolean> | null {
  let kept: string | null = null;
  try {
    kept = window.localStorage.getItem(key);
  } catch {
    // As if signed out.
  }
  const before = kept === null ? null : here || kept || null;
  if (before === null) return null;
  return browserHostAccess(window.location.origin).then(({ authorityKey }) => {
    const switched = authorityKey !== undefined && authorityKey !== before;
    keep(switched ? "" : null);
    return switched;
  });
}
