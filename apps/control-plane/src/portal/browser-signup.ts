import {
  appleMark,
  brandMark,
  escapeHtml,
  frame,
  googleMark,
  icon,
  statusMark,
} from "@opensteer/shared/browserPage";
import type { BrowserOnly } from "../cloud-computers/browser-only.js";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";

export const browserSignupPath = "/browser";
export const browserSignupPrivacyPath = `${browserSignupPath}/privacy`;

type Access = Awaited<ReturnType<BrowserOnly["access"]>>;

/** Too many at once, or one person too often. It asks the database nothing. */
export function browserSignupBusyBody(name: string) {
  return frame({
    art: brandMark("large"),
    title: `${name} waiting list`,
    description: "Please try again in a moment.",
    content: `<div class="moves"><a class="btn btn--large" href="${browserSignupPath}">Back to the list</a></div>`,
  });
}

/** Only a person who has checked this address can choose to join. */
export function browserSignupBody(input: {
  name: string;
  apple: boolean;
  google: boolean;
  signInPath: string;
  signup?: Access["signup"];
  /** A browser is bought here; whoever is signed in gets this page instead. */
  plans?: (account: string, privacy: string) => string;
  website?: URL;
  sold?: boolean;
  person?: { accountId: ControlPlaneAccountId; access: Access; full: boolean };
}) {
  const name = input.name;
  const href = (provider: "apple" | "google") =>
    escapeHtml(
      `${input.signInPath}?${new URLSearchParams({ provider, return: browserSignupPath })}`,
    );
  const apple = input.apple
    ? `<a class="btn btn--apple" href="${href("apple")}">${appleMark()}Continue with Apple</a>`
    : "";
  const google = input.google
    ? `<a class="btn" href="${href("google")}">${googleMark()}Continue with Google</a>`
    : "";
  const choices = `<div class="providers">${apple}${google}</div>`;
  const privacy = `<a href="${browserSignupPrivacyPath}">Privacy</a>`;
  const title = input.signup || input.sold ? name : `${name} waiting list`;
  const requirements =
    "Requires a Mac with Apple silicon and macOS 26. For now it's for people in the United States, 18 and over.";
  if (!input.person)
    return frame({
      art: brandMark("large"),
      title,
      description: apple || google ? requirements : "Sign-in is unavailable right now.",
      content: choices,
      foot: { start: privacy },
    });

  const { accountId, access, full } = input.person;
  const change =
    apple || google
      ? `<details class="fold"><summary>${icon("chevron")}Use another account</summary>${choices}</details>`
      : "";
  const account = `<div><p class="lead">Signed in as <strong>${escapeHtml(access.label)}</strong></p>${change}</div>`;
  if (input.plans) return input.plans(account, privacy);
  const move = (join: boolean) =>
    `<form method="post" action="${browserSignupPath}"><input type="hidden" name="account" value="${escapeHtml(accountId)}"><button class="btn btn--large${join ? " btn--primary" : ""}" type="submit" name="action" value="${join ? "join" : "leave"}">${join ? "Join" : "Leave"}</button></form>`;

  if (input.signup) {
    const foot = { start: privacy };
    if (access.access === "ready" && access.canDelete)
      return frame({
        art: statusMark("ok", "check"),
        title: "You're in",
        description: `Open ${name} on your Mac and sign in with this account.`,
        content: account,
        foot,
      });
    if (access.waiting)
      return frame({
        art: statusMark("ok", "check"),
        title: `You're number ${access.number}`,
        description:
          "When there's room, you're in automatically. Check back here or in the app. If you leave, you give up your place.",
        content: account + move(false),
        foot,
      });
    if (access.access === "invitation") {
      if (!access.signup?.open)
        return frame({
          title,
          description: "Sign-ups are closed for now.",
          content: account,
          foot,
        });
      const legal = (path: string, text: string) =>
        `<a href="${escapeHtml(new URL("/cloud/" + path, input.website).href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
      return frame({
        title,
        description: `If there's no room, you'll get a number in line. Check back in ${name} with the same account.`,
        content:
          account +
          `<form class="form" method="post" action="${browserSignupPath}">
          <input type="hidden" name="account" value="${escapeHtml(accountId)}">
          <input type="hidden" name="terms" value="${escapeHtml(access.signup.terms)}">
          <label class="consent"><input type="checkbox" required name="adult" value="yes"><span>I'm 18 or older.</span></label>
          <label class="consent"><input type="checkbox" required name="usResident" value="yes"><span>I live in the United States.</span></label>
          <label class="consent"><input type="checkbox" required name="agree" value="yes"><span>I agree to the ${legal("terms", "Terms")} and ${legal("acceptable-use", "Acceptable Use Policy")} and have read the ${legal("privacy", "Privacy Policy")}.</span></label>
          <button class="btn btn--primary btn--large" type="submit" name="action" value="signup">Join ${escapeHtml(name)}</button>
        </form>`,
        foot,
      });
    }
  }

  if (access.waiting)
    return frame({
      art: statusMark("ok", "check"),
      title: `You're number ${access.number}`,
      description: `You're on the ${name} waiting list. If you leave, you give up your place.`,
      content: account + move(false),
      foot: { start: privacy },
    });

  if (access.access === "invitation" && !full)
    return frame({
      art: brandMark("large"),
      title,
      description: requirements,
      content: `${account}<p class="lead">You can leave the list here while you wait. ${privacy}</p>${move(true)}`,
    });

  const hasBrowser = access.canDelete
    ? `You already have ${name}.`
    : "This account already has an Opensteer Cloud Computer. To join the list, use another account.";
  const messages = {
    ready: hasBrowser,
    unavailable: hasBrowser,
    invited: `Open ${name} on your Mac and sign in with this address.`,
    full: `${name} is unavailable right now.`,
    invitation: "The waiting list is full.",
    deleting: "Your browser is being deleted.",
    stopped: `${name} is unavailable for this account.`,
  };
  return frame({
    title,
    description: messages[access.access],
    content: account,
    foot: { start: privacy },
  });
}
