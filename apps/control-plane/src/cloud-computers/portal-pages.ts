import {
  cloudComputerPriceLine,
  linuxIdleBlockerDetail,
  personalLinuxStatus,
  personalComputerPower,
  cloudComputerReasonNext,
  cloudComputerLapseSentence,
  giftFileDeadline,
  cloudComputerReasonSentence,
  cloudComputerStepLabel,
  cloudComputerSuspendWarning,
  cloudWords,
  sharedFolderPowerWarning,
  sharedFolderWarning,
  CloudComputerReasonCodeSchema,
  type CloudComputerCopyId,
  type CloudComputerDeletion,
  type CloudComputerListResponse,
  type CloudComputerPreparationStep,
  type CloudComputerReasonCode,
  type CloudComputerView,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import {
  brandMark,
  escapeHtml,
  frame,
  icon,
  identity,
  statusPageBody,
  tile,
  type BrowserPageIcon,
} from "@opensteer/shared/browserPage";
import { noSignIn, signInLinks, type SignInLinks } from "../portal/pages.js";
import { agreementFor, beforeYouStartLinks } from "./before-you-start.js";
import { linuxSettings, linuxSettingsAnchor } from "./portal-linux-settings.js";

/**
 * The Opensteer website's Cloud Computer pages, in the words and order of the apps'
 * Cloud Computer screens. Every page works without a script: forms post, confirmations
 * open in place, and a page still being set up asks the browser to load it again.
 */

export const cloudComputerPortalPath = "/cloud-computer";
/** Where a sign-in on the first page comes back to: their computer, or the line for one. */
export const cloudComputerStartPortalPath = "/cloud-computer/start";
export const cloudComputerLinePortalPath = "/cloud-computer/line";
/** The text before the first start. Every way into the computer leads here until it is agreed to. */
export const cloudComputerAgreePortalPath = "/cloud-computer/agree";
/** The person's page of their computer, where it can be deleted, also for who doesn't agree. */
export const cloudComputerManagePortalPath = `${cloudComputerPortalPath}?manage`;
export const cloudComputerCheckoutPortalPath = "/cloud-computer/checkout";
export const cloudComputerCancelPortalPath = "/cloud-computer/cancel";
export const cloudComputerBillingPortalPath = "/cloud-computer/billing";
export const cloudComputerWorkspacePortalPath = "/cloud-computer/workspace";
export const cloudComputerWorkspaceAnchor = `${cloudComputerPortalPath}#linux-workspace`;
export const cloudComputerSettingsAnchor = `${cloudComputerPortalPath}#${linuxSettingsAnchor}`;
export const cloudComputerActionPortalPath = (action: "suspend" | "resume" | "delete") =>
  `/cloud-computer/${action}`;

type Plan = CloudComputerListResponse["plan"];
type Computer = Exclude<CloudComputerView, { status: "deleted" }>;

/** The account signed in, at the foot of each page, with where "Switch account" posts. */
export interface CloudComputerPageAccount {
  readonly email: string;
  readonly signOutAction: string;
  /** The account page, the foot's way back. */
  readonly accountHref: string;
}

/** Something the Account said no to, and what the person can do next. */
export interface CloudComputerRefusal {
  readonly sentence: string;
  readonly next: string;
}

export type CloudComputerLanding =
  | { readonly kind: "signed-out"; readonly plan: Plan | null; readonly signInHref: string }
  | {
      readonly kind: "offer";
      readonly plan: Plan | null;
      readonly deleted: boolean;
      readonly given?: true;
      readonly deletion?: CloudComputerDeletion;
    }
  | {
      readonly kind: "computer";
      readonly plan: Plan;
      readonly computer: Computer;
      /** Where "Open" posts: the Account's sign-in at this Opensteer's stable address. */
      readonly openAction: string | null;
    };

/** The Account's reason in the app's own words where it has them, else as the Account gave it. */
export function cloudComputerReason(computer: {
  readonly reason: string;
  readonly reasonCode?: CloudComputerReasonCode | undefined;
}): string {
  return cloudComputerReasonSentence(computer.reasonCode) ?? computer.reason;
}

const points: readonly (readonly [BrowserPageIcon, CloudComputerCopyId, CloudComputerCopyId])[] = [
  ["clock", "cloud.point.awake.title", "cloud.point.awake.detail"],
  ["link", "cloud.point.ip.title", "cloud.point.ip.detail"],
  ["shield", "cloud.point.backup.title", "cloud.point.backup.detail"],
  ["laptop", "cloud.point.mac.title", "cloud.point.mac.detail"],
];

/** A Cloud Computer page in the website's frame, with the account at its foot. */
function page(input: {
  readonly account: CloudComputerPageAccount | null;
  readonly title?: string;
  readonly description?: string;
  readonly content: string;
  /** The foot's moves, after the way back to the account page. */
  readonly end?: string;
}): string {
  const account = input.account;
  return frame({
    art: tile("cloud"),
    title: input.title ?? cloudWords("cloud.title"),
    description: input.description ?? cloudWords("cloud.lead"),
    content: input.content,
    ...(account
      ? {
          foot: {
            start: identity({ email: account.email, switchAction: account.signOutAction }),
            end: `<a class="btn btn--ghost" href="${escapeHtml(account.accountHref)}">Account</a>${input.end ?? ""}`,
          },
        }
      : input.end
        ? { foot: { end: input.end } }
        : {}),
  });
}

function row(input: {
  readonly icon: BrowserPageIcon;
  readonly title: string;
  readonly detail?: string | null;
  readonly tone?: "ok" | "busy" | "warn" | "muted";
  readonly mono?: boolean;
  readonly notice?: string | undefined;
}): string {
  const dot = input.tone ? `<span class="dot dot--${input.tone}" aria-hidden="true"></span>` : "";
  const detail = input.detail
    ? `<span class="row__detail${input.tone === "warn" ? " row__detail--warn" : ""}${input.mono ? " mono" : ""}">${escapeHtml(input.detail)}</span>`
    : "";
  const notice = input.notice
    ? `<span class="row__detail" role="status">${escapeHtml(input.notice)}</span>`
    : "";
  return `<li class="row"><span class="row__icon">${icon(input.icon)}</span><span class="row__text"><span class="row__title">${escapeHtml(input.title)}${dot}</span>${detail}${notice}</span></li>`;
}

function whatItIs(personalLinux = false, browser = false): string {
  const linux = personalLinux
    ? row({
        icon: "server",
        title: cloudWords("cloud.personal.install"),
        detail: cloudWords("cloud.personal.installDetail"),
      })
    : "";
  return `<ul class="panel">${linux}${points
    .filter(([, title]) => browser || title !== "cloud.point.ip.title")
    .map(([mark, title, detail]) =>
      row({ icon: mark, title: cloudWords(title), detail: cloudWords(detail) }),
    )
    .join("")}</ul>`;
}

function price(plan: Plan | null): string {
  if (!plan) return note(cloudWords("cloud.notForSaleDetail"));
  return `<p class="lead"><strong>${escapeHtml(cloudComputerPriceLine(plan, "en-US").line)}</strong><br>${escapeHtml(cloudWords("cloud.priceDetail"))}</p>`;
}

/** Without a browser there are no sites to sign in to on it. */
function changes(personalLinux = false, browser = false): string {
  return `<h2 class="section-title">${escapeHtml(cloudWords("cloud.changes.title"))}</h2><p class="lead">${escapeHtml(cloudWords(personalLinux || !browser ? "cloud.personal.changes" : "cloud.changes.detail"))}</p>`;
}

function alert(refusal: CloudComputerRefusal | null): string {
  return refusal
    ? `<div class="alert" role="alert"><p class="alert__title">${escapeHtml(refusal.sentence)}</p><p class="lead">${escapeHtml(refusal.next)}</p></div>`
    : "";
}

export function renewalNotice(computer?: CloudComputerView): string {
  if (!computer?.renewalFailed) return "";
  const until = computer.billingGraceUntil;
  const suspended =
    computer.status === "suspended" && computer.reasonCode === "cloud-computer-owner-suspended";
  const effect = suspended
    ? "Your subscription will end if payment hasn’t gone through by then. Your computer stays off until you resume it, even if payment succeeds."
    : "If payment hasn’t gone through by then, your subscription will end and your computer will pause.";
  const detail = until
    ? computer.canResubscribe
      ? `Your subscription has ended. Your card won’t be tried again. Grace ends on ${day(until)} at ${until.slice(11, 16)} UTC. Buying again ends grace and starts a new billing period now on the same computer. ${suspended ? "Your computer stays off until you resume it or buy again." : "If you don’t buy again, your computer will pause when grace ends."}`
      : `Your card may be tried again until ${day(until)} at ${until.slice(11, 16)} UTC. ${effect} ${suspended ? "" : cloudComputerSuspendWarning(computer)}`
    : computer.canResubscribe
      ? `Your computer is paused. Nothing has been deleted. There are no more charges for this subscription. Buy again to start a new billing period on the same computer.${suspended ? " Buying again also resumes it." : ""}`
      : "We’re checking your subscription with Stripe. Check back before making another payment.";
  const actions = until
    ? `${computer.canResubscribe ? `<a class="btn btn--primary" href="${cloudComputerCheckoutPortalPath}">Buy again</a>` : `<a class="btn btn--primary" href="${cloudComputerBillingPortalPath}">Update card</a>`}
    <details class="confirm"><summary class="btn">Cancel subscription</summary>
    <p class="lead">${suspended ? "Your computer will stay off." : "Your computer will pause now."} We’ll stop further charges. ${escapeHtml(cloudComputerSuspendWarning(computer))} If the payment has just gone through, you can use the computer until the paid period ends.</p>
    <form method="post" action="${cloudComputerCancelPortalPath}">
      <input type="hidden" name="id" value="${escapeHtml(computer.id)}">
      <input type="hidden" name="until" value="${escapeHtml(until)}">
      <button class="btn btn--destructive" type="submit">Confirm cancellation</button>
    </form></details>`
    : "";
  return `<div class="alert" role="alert"><p class="alert__title">Your Cloud Computer renewal payment failed.</p><p class="lead">${escapeHtml(detail)}</p>${actions}</div>`;
}

export function renewalWarningBody(
  account: CloudComputerPageAccount,
  computer: CloudComputerView,
): string {
  return page({
    account,
    title: "Cloud Computer renewal",
    description: "You can keep using your computer while you resolve the payment.",
    content: `${renewalNotice(computer)}<a class="btn btn--block" href="/?continue">Continue</a>`,
  });
}

function note(text: string | null): string {
  return text ? `<p class="lead" role="status">${escapeHtml(text)}</p>` : "";
}

/** `{portal}/cloud-computer`: what it is and its price, or where the person's one stands. */
export function cloudComputerLandingBody(input: {
  /** The account signed in; null on the signed-out page. */
  readonly account: CloudComputerPageAccount | null;
  readonly state: CloudComputerLanding;
  readonly refusal: CloudComputerRefusal | null;
  readonly notice: string | null;
  /** What a given one costs and until when, while they are given away. */
  readonly preview?: CloudComputerPreview | null;
}): string {
  const { account, state } = input;
  const personal =
    state.kind === "computer" ? state.computer.personalLinux : state.plan?.personalLinux;
  const description = personal ? cloudWords("cloud.personal.lead") : undefined;
  const lead = description ? { description } : {};
  if (state.kind === "signed-out")
    return page({
      account: null,
      ...lead,
      content: `${whatItIs(personal, state.plan?.browser)}${price(state.plan)}${changes(personal, state.plan?.browser)}`,
      end: `<a class="btn btn--primary" href="${escapeHtml(state.signInHref)}">${escapeHtml(cloudWords("cloud.web.signIn"))}</a>`,
    });
  if (state.kind === "offer")
    return page({
      account,
      ...lead,
      content: `${alert(input.refusal)}${note(input.notice)}${state.deleted ? note(cloudWords(state.given ? "cloud.deleted.given" : "cloud.web.deleted.detail")) : ""}${deletionNotes(state.deletion)}${whatItIs(personal, state.plan?.browser)}${price(state.plan)}${changes(personal, state.plan?.browser)}`,
      ...(state.plan
        ? {
            end: `<a class="btn btn--primary" href="${cloudComputerCheckoutPortalPath}">${escapeHtml(cloudWords("cloud.checkout"))}</a>`,
          }
        : {}),
    });
  const { computer } = state;
  // previewOf excludes older gifts. A customer can also have bought during the preview.
  const guest = computer.given === true && input.preview != null;
  const hideAppGuide = guest || (personal && computer.given);
  if (computer.status === "preparing")
    return cloudComputerSetupBody({
      account,
      computer,
      refusal: input.refusal,
      notice: input.notice,
    });
  const deleting =
    computer.status === "needs_attention" &&
    computer.reasonCode === "cloud-computer-deletion-pending";
  const linux =
    personal && computer.status === "ready"
      ? personalLinuxStatus(computer.workspace, !computer.silent)
      : null;
  const folderWarning =
    computer.status === "ready" ? sharedFolderWarning(computer.workspace?.sharedFolder) : null;
  const folder = folderWarning
    ? row({ icon: "server", title: "Shared folder", detail: folderWarning, tone: "warn" })
    : "";
  const silent = computer.status === "ready" && computer.silent === true;
  const trafficNotice =
    linux && computer.status === "ready" ? computer.workspace?.trafficNotice : undefined;
  const status = silent
    ? row({
        icon: "server",
        title: cloudWords("cloud.status.not-responding"),
        detail: cloudWords("cloud.reason.not-responding"),
        notice: trafficNotice,
        tone: "warn",
      })
    : computer.status === "ready"
      ? linux
        ? row({
            icon: "server",
            title: linux.label,
            detail: linux.reason,
            notice: trafficNotice,
            tone:
              linux.tone === "good"
                ? "ok"
                : linux.tone === "attention"
                  ? "warn"
                  : linux.pending
                    ? "busy"
                    : "muted",
          })
        : row({ icon: "server", title: cloudWords("cloud.status.running"), tone: "ok" })
      : computer.status === "waiting-for-opensteer"
        ? row({
            icon: "server",
            title: "Waiting for Opensteer",
            detail: [
              cloudWords("cloud.move.waiting"),
              cloudWords("cloud.move.update"),
              ...(computer.given ? [] : [cloudWords("cloud.move.paying")]),
            ].join(" "),
            tone: "busy",
          })
        : computer.status === "suspended"
          ? row({
              icon: "server",
              title: cloudWords("cloud.status.suspended"),
              detail: [
                cloudComputerReason(computer),
                computer.given && computer.left && !computer.canReturn && computer.lapseDeletesAt
                  ? cloudWords("cloud.given.leftRemoval", {
                      date: giftFileDeadline(computer.lapseDeletesAt),
                    })
                  : cloudComputerLapseSentence(computer, computer.given ? giftFileDeadline : day),
              ]
                .filter(Boolean)
                .join(" "),
              tone: "muted",
            })
          : row({
              icon: "server",
              title: cloudWords("cloud.status.attention"),
              detail: cloudComputerReason(computer),
              tone: "warn",
            });
  const address =
    computer.status === "ready"
      ? row({
          icon: "link",
          title: cloudWords("cloud.address"),
          detail: computer.address,
          mono: true,
        })
      : "";
  const notHosted = computer.ownBrowser || computer.noBrowser;
  const egress = notHosted
    ? ""
    : computer.egress === "assigned"
      ? row({
          icon: "shield",
          title: `${cloudWords("cloud.ip.title")} · ${cloudWords("cloud.ip.assigned")}`,
          detail: cloudWords("cloud.ip.assignedDetail"),
          tone: "ok",
        })
      : computer.egress === "pending"
        ? row({
            icon: "shield",
            title: `${cloudWords("cloud.ip.title")} · ${cloudWords("cloud.ip.pending")}`,
            detail: cloudWords("cloud.ip.pendingDetail"),
            tone: "busy",
          })
        : row({
            icon: "shield",
            title: `${cloudWords("cloud.ip.title")} · ${cloudWords("cloud.ip.paused")}`,
            detail: cloudWords("cloud.ip.pausedDetail"),
            tone: "warn",
          });
  const ready =
    guest && computer.status === "ready"
      ? note(cloudWords("cloud.web.guest"))
      : computer.status === "ready" && !personal
        ? `<p class="notice">${icon("check")}<span>${escapeHtml(cloudWords("cloud.ready.title"))}. ${escapeHtml(cloudWords("cloud.web.useIt"))}</span></p>`
        : "";
  const hidden = `<input type="hidden" name="id" value="${escapeHtml(computer.id)}">`;
  const power = deleting
    ? ""
    : `${
        computer.canResubscribe && !computer.billingGraceUntil
          ? `<a class="btn btn--primary btn--block" href="${cloudComputerCheckoutPortalPath}">${escapeHtml(cloudWords("cloud.plan.restart"))}</a>`
          : (computer.renewalFailed && !computer.billingGraceUntil) ||
              (computer.given && computer.lapseDeletesAt && !computer.canReturn)
            ? "" // Payment or the operator must restore access first.
            : computer.status === "suspended"
              ? `<form method="post" action="${cloudComputerActionPortalPath("resume")}">${hidden}<button class="btn btn--primary btn--block" type="submit">${escapeHtml(cloudWords("cloud.resume"))}</button></form>`
              : `<details class="confirm"><summary class="btn btn--block">${escapeHtml(cloudWords("cloud.suspend"))}</summary>
        <p class="lead"><strong>${escapeHtml(cloudWords("cloud.suspend.title"))}</strong> ${escapeHtml(cloudComputerSuspendWarning(computer))}</p>
        <form method="post" action="${cloudComputerActionPortalPath("suspend")}">${hidden}<button class="btn btn--block" type="submit">${escapeHtml(cloudWords("cloud.suspend"))}</button></form></details>`
      }
      <details class="confirm"${input.refusal?.sentence === cloudWords("cloud.web.typeWord") ? " open" : ""}><summary class="btn btn--block btn--danger">${escapeHtml(cloudWords("cloud.delete"))}</summary>
        <p class="lead"><strong>${escapeHtml(cloudWords("cloud.delete.title"))}</strong> ${escapeHtml(computer.given ? cloudWords("cloud.delete.given") : personal ? `${cloudWords("cloud.personal.delete")} ${cloudWords("cloud.delete.details")}` : cloudWords("cloud.delete.body"))}</p>
        <form class="form" method="post" action="${cloudComputerActionPortalPath("delete")}">${hidden}
          <label class="field"><input name="confirm" autocomplete="off" aria-label="${escapeHtml(cloudWords("cloud.delete.typeToConfirm"))}" placeholder="${escapeHtml(cloudWords("cloud.delete.typeToConfirm"))}" required></label>
          <button class="btn btn--destructive btn--block" type="submit">${escapeHtml(cloudWords("cloud.delete.confirm"))}</button>
        </form></details>`;
  return page({
    account,
    ...lead,
    content: `${renewalNotice(computer)}${alert(input.refusal)}${note(input.notice)}${ready}${state.openAction ? `<form method="post" action="${escapeHtml(state.openAction)}"><button class="btn btn--primary btn--block" type="submit">${escapeHtml(cloudWords("cloud.ready.open"))}</button></form>` : ""}<ul class="panel">${folder}${status}${address}${egress}${details(computer)}</ul>
    ${deletionNotes(computer.deletion)}
    ${computer.status === "ready" && computer.workspace ? `${linuxWorkspace(computer.id, computer.workspace, personal, hideAppGuide)}${linuxSettings({ id: computer.id, path: cloudComputerWorkspacePortalPath, workspace: computer.workspace, summary: computer.given ? "given" : personal ? "personal" : "linux", guest })}` : linux ? `<a class="btn btn--block" href="${cloudComputerPortalPath}">Check status</a>` : ""}
    ${
      computer.given
        ? note(
            input.preview && !computer.lapseDeletesAt
              ? previewTerms(
                  input.preview,
                  "cloud.preview.terms",
                  computer.status === "ready" ? computer.workspace : undefined,
                )
              : cloudWords("cloud.given"),
          )
        : `<h2 class="section-title">${escapeHtml(cloudWords("cloud.plan.title"))}</h2><p class="lead">${escapeHtml(cloudComputerPriceLine(state.plan, "en-US").line)}${computer.renewsAt ? `<br>${escapeHtml(cloudWords("cloud.renews", { date: day(computer.renewsAt) }))}` : ""}</p>
    ${computer.renewalFailed ? "" : `<a class="btn btn--block" href="${cloudComputerBillingPortalPath}">${escapeHtml(cloudWords("cloud.web.manageBilling"))}</a>`}`
    }
    <div class="stack">${power}</div>`,
  });
}

/** What a Cloud Computer costs while it is given away, said the same everywhere. */
export interface CloudComputerPreview {
  readonly freeUntil: string;
  readonly extraUsdADay?: number | undefined;
}

/** A line of `agreementFor` as markup: its bold, its links and its marks, and nothing else. */
export function agreementLine(
  line: string,
  preview: Pick<CloudComputerPreview, "freeUntil"> & { readonly contact: string },
): string {
  return escapeHtml(line)
    .replaceAll("{CONTACT}", escapeHtml(preview.contact))
    .replaceAll("{DATE}", freeUntilFormat.format(new Date(preview.freeUntil)))
    .replace(/\*\*(.+?)\*\*/gu, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\(([\w.-]+)\)/gu, (_all, words: string, name: string) => {
      const href = beforeYouStartLinks[name];
      if (!href) throw new Error(`No address for ${name}`);
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${words}</a>`;
    });
}

/** `{portal}/cloud-computer/agree`: what somebody agrees to before they go in, and one button. */
export function cloudComputerAgreementBody(input: {
  readonly account: CloudComputerPageAccount;
  readonly preview: Pick<CloudComputerPreview, "freeUntil"> & {
    readonly contact: string;
    readonly includedAi?: boolean;
    readonly ownBrowser?: boolean;
  };
}): string {
  const { account, preview } = input;
  const { agree, button, lead, points, refuse, refuseLink, title, version } = agreementFor(
    preview.includedAi,
    preview.ownBrowser,
  );
  const line = (text: string) => agreementLine(text, preview);
  return frame({
    title,
    description: lead,
    content: `<ul class="agreement">${points
      .map((point) => `<li>${line(point)}</li>`)
      .join(
        "",
      )}</ul><form class="stack" method="post" action="${cloudComputerAgreePortalPath}"><input type="hidden" name="version" value="${escapeHtml(version)}"><p class="agreement__say">${line(agree)}</p><div class="moves"><button class="btn btn--primary btn--large" type="submit">${escapeHtml(button)}</button></div></form><p class="fine">${escapeHtml(refuse)} <a href="${cloudComputerManagePortalPath}">${escapeHtml(refuseLink)}</a></p>`,
    foot: { start: identity({ email: account.email, switchAction: account.signOutAction }) },
  });
}

const freeUntilFormat = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  timeZone: "UTC",
});
export function previewTerms(
  preview: CloudComputerPreview,
  id: "cloud.preview.start" | "cloud.preview.terms" = "cloud.preview.terms",
  workspace?: LinuxWorkspace,
): string {
  if (id === "cloud.preview.start") {
    return preview.extraUsdADay === undefined
      ? cloudWords("cloud.preview.startFree")
      : cloudWords("cloud.preview.start", { limit: `$${preview.extraUsdADay}` });
  }
  const date = freeUntilFormat.format(new Date(preview.freeUntil));
  if (
    preview.extraUsdADay === undefined ||
    (workspace !== undefined && !workspace.workerLimit && !workspace.activeWorkers)
  ) {
    return cloudWords("cloud.preview.free", { date });
  }
  const limit =
    workspace === undefined
      ? preview.extraUsdADay
      : Math.min(
          preview.extraUsdADay,
          workspace.workerDayMostUsd ?? Infinity,
          workspace.workerDayUsd ?? Infinity,
        );
  return cloudWords(id, { date, limit: `$${limit}` });
}

/** `{portal}/cloud-computer` signed out, while they are given away: what it is, and the way in. */
export function cloudComputerStartBody(input: {
  readonly preview: CloudComputerPreview;
  readonly signIn: SignInLinks;
}): string {
  return frame({
    art: brandMark("large"),
    title: cloudWords("cloud.start.title"),
    description: cloudWords("cloud.start.detail"),
    content: `${signInLinks(input.signIn) || noSignIn}<p class="fine">${escapeHtml(cloudWords("cloud.start.signIn"))}<br>${escapeHtml(previewTerms(input.preview, "cloud.preview.start"))}</p>`,
  });
}

/** Signed in, with no Cloud Computer yet: the person's place in line, or the way into it. */
export function cloudComputerLineBody(input: {
  readonly account: CloudComputerPageAccount;
  readonly downloadUrl: string | null;
  /** The last refresh may be the first time this person sees the final cleanup date. */
  readonly deletion?: CloudComputerDeletion;
  /** While nobody can buy one, the page names no other way to have an Opensteer. */
  readonly salesClosed: boolean;
  /** Their place; null when they aren't in line, `closed` while there is none. */
  readonly place: { readonly number: number } | null | "closed";
}): string {
  const { account, place } = input;
  const { email } = account;
  const form = (action: "join" | "leave", label: string, kind: string) =>
    `<form method="post" action="${cloudComputerLinePortalPath}"><button class="${kind}" type="submit" name="action" value="${action}">${escapeHtml(label)}</button></form>`;
  const here = input.salesClosed
    ? ""
    : `<p class="lead">${escapeHtml(cloudWords("cloud.line.here"))}${
        input.downloadUrl
          ? ` <a href="${escapeHtml(input.downloadUrl)}" target="_blank" rel="noopener">Download it</a>`
          : ""
      }</p>`;
  const said =
    place === "closed"
      ? { title: cloudWords("cloud.line.title"), description: cloudWords("cloud.line.closed") }
      : place
        ? {
            title: cloudWords("cloud.line.number", { number: String(place.number) }),
            description: cloudWords("cloud.line.numberDetail", { email }),
          }
        : {
            title: cloudWords("cloud.line.title"),
            description: cloudWords("cloud.line.detail", { email }),
          };
  const move =
    place === "closed"
      ? ""
      : place
        ? form("leave", cloudWords("cloud.line.leave"), "quiet-btn")
        : form("join", cloudWords("cloud.line.join"), "btn btn--primary btn--large");
  const actions = place && place !== "closed" ? `${here}${move}` : `${move}${here}`;
  const receipt = input.deletion ? deletionDates(input.deletion).map(note).join("") : "";
  return frame({
    ...(receipt ? { title: cloudWords("cloud.title") } : said),
    content: receipt
      ? `${receipt}<h2 class="section-title">${escapeHtml(said.title)}</h2><p class="lead">${escapeHtml(said.description)}</p>${actions}`
      : actions,
    foot: { start: identity({ email, switchAction: account.signOutAction }) },
  });
}

/** They came by an invitation, signed in with an address that has none. */
export function cloudComputerOtherAddressBody(input: {
  readonly account: CloudComputerPageAccount;
  readonly signIn: SignInLinks;
}): string {
  const { email, signOutAction } = input.account;
  return frame({
    title: cloudWords("cloud.other.title"),
    description: cloudWords("cloud.other.detail", { email }),
    content: `${signInLinks(input.signIn) || noSignIn}<p class="fine"><a href="${cloudComputerPortalPath}">Go on without the invitation, as ${escapeHtml(email)}</a></p>`,
    foot: { start: identity({ email, switchAction: signOutAction }) },
  });
}

const linuxTitles = {
  available: "Set up Linux",
  starting: "Starting Linux…",
  running: "Linux is running",
  stopping: "Stopping Linux…",
  stopped: "Linux is stopped",
  failed: "Linux needs attention",
} as const;

/** Power, and another try at connecting a person's own Ubuntu. Keys stay in the app. */
function linuxWorkspace(
  id: string,
  workspace: LinuxWorkspace,
  personal = false,
  hideAppGuide = false,
): string {
  const { state, revision, activeWorkers, alwaysOn } = workspace;
  const risk = sharedFolderPowerWarning(workspace);
  const power = personal ? personalComputerPower(workspace) : null;
  const resting = workspace.trafficToday?.rest;
  const sleeping = !resting && state === "stopped" && workspace.autoWake;
  const failed = state === "failed" && !power?.pending;
  const setup = state === "available";
  const pending = state === "starting" || state === "stopping";
  const title = sleeping ? "Linux is sleeping" : linuxTitles[state];
  const detail = setup
    ? "Install apps, keep projects and run agents on a personal Linux machine."
    : failed
      ? "We couldn’t confirm the state of Linux. It may still be running."
      : sleeping
        ? "Tasks and automations can wake Linux, which can cost money." +
          (risk ? "" : " Keep it stopped to prevent automatic wakeups until you start it again.")
        : pending
          ? "Check the status again in a moment."
          : (linuxIdleBlockerDetail(workspace) ?? "Opensteer stays online when Linux stops.");
  const status = row({
    icon: "server",
    title,
    detail,
    notice: workspace.trafficNotice,
    tone: failed ? "warn" : pending ? "busy" : state === "running" ? "ok" : "muted",
  });
  const form = (action: "start" | "stop" | "connect", label: string) =>
    `<form method="post" action="${cloudComputerWorkspacePortalPath}">
      <input type="hidden" name="id" value="${escapeHtml(id)}">
      <input type="hidden" name="revision" value="${revision}">
      <button class="btn btn--block" type="submit" name="action" value="${action}">${escapeHtml(label)}</button>
    </form>`;
  // A personal computer's plan has its running time in it.
  const startNote = power
    ? alwaysOn
      ? "Once started, your computer stays on until you shut it down."
      : null
    : `${alwaysOn ? "Once started, Linux stays on until you stop it. " : ""}Running time can cost money.`;
  const start =
    !resting && (state === "stopped" || failed)
      ? `${startNote ? `<p class="lead">${startNote}</p>` : ""}${form("start", power?.start ?? "Start Linux")}`
      : "";
  let stop = "";
  if (state === "running" || failed || sleeping) {
    const warning =
      note(risk ?? null) + (activeWorkers ? note(cloudWords("cloud.linux.stopWorkers")) : "");
    if (power) {
      stop = `<details class="confirm"><summary class="btn btn--block">${escapeHtml(power.stop)}</summary>
        <p class="lead"><strong>${escapeHtml(power.question)}</strong> ${escapeHtml(power.warning)}</p>
        ${warning}${form("stop", "Confirm shutdown")}</details>`;
    } else if (sleeping)
      stop = `<p class="lead">This turns Linux fully off. Any work held only in memory is lost.</p>${warning}${form("stop", "Keep Linux stopped")}`;
    else
      stop = `<details class="confirm"><summary class="btn btn--block">Stop Linux</summary>
        <p class="lead"><strong>Save your work first.</strong> This closes programs and SSH sessions. You can lose unsaved work. Linux tasks wait until you start it again.</p>
        ${warning}${form("stop", "Confirm stop")}</details>`;
  }
  // Where the apps offer it, and with their words.
  const connect =
    power &&
    state === "running" &&
    !workspace.connectionPendingUpdate &&
    (workspace.device === "available" || workspace.device === "expired")
      ? `<details class="confirm"><summary class="btn btn--block">${escapeHtml(cloudWords("cloud.personal.retry"))}</summary>
        <p class="lead">${escapeHtml(cloudWords("cloud.personal.retryConfirm"))}</p>
        ${form("connect", "Allow and try again")}</details>`
      : "";
  const appSetup = setup && workspace.device === "available" && !workspace.connectionPendingUpdate;
  const guide = personal
    ? ""
    : appSetup
      ? "Choose Set up and connect."
      : setup && workspace.connectionPendingUpdate
        ? "Wait for your Cloud Computer to confirm Linux support, or set up SSH in the desktop app."
        : setup
          ? "Use the desktop app to set up SSH access."
          : "";
  return `<section class="stack" aria-labelledby="linux-workspace">
    <h2 class="section-title" id="linux-workspace">${personal ? escapeHtml(cloudWords("cloud.personal.power")) : "Linux workspace"}</h2>
    ${personal ? note(linuxIdleBlockerDetail(workspace, true) ?? null) : `<ul class="panel">${status}</ul>`}
    ${connect}${start}${stop}
    <a class="btn btn--block" href="${cloudComputerPortalPath}">Check status</a>
    ${hideAppGuide ? "" : `<p class="fine">For ${personal ? "more settings" : "Linux settings"}, sign in with this account in the Opensteer desktop or mobile app. Open Settings → Account → Opensteer Cloud Computer. ${escapeHtml(guide)}</p>`}
  </section>`;
}

const dayFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });
function day(iso: string): string {
  return dayFormat.format(new Date(iso));
}

export function cloudComputerDeletionLines(deletion?: CloudComputerDeletion): string[] {
  return deletion ? deletionDates(deletion).concat(cloudWords("cloud.deletion.copies")) : [];
}

function deletionDates(deletion: CloudComputerDeletion): string[] {
  return (
    [
      ["cloud.deletion.computer", deletion.computerDestroyedAt],
      ["cloud.deletion.backups", deletion.backupsUnreadableAt],
      ["cloud.deletion.storage", deletion.storedBackupDataRemovedAt],
    ] as const
  ).map(([id, done]) =>
    cloudWords(done ? "cloud.deletion.done" : "cloud.deletion.pending", {
      fact: cloudWords(id),
      date: day(done ?? deletion.requestedAt),
    }),
  );
}

function deletionNotes(deletion?: CloudComputerDeletion): string {
  return cloudComputerDeletionLines(deletion).map(note).join("");
}

function details(computer: CloudComputerView): string {
  return computer.region
    ? row({ icon: "clock", title: cloudWords("cloud.region"), detail: computer.region.label })
    : "";
}

type Setting = Extract<
  CloudComputerView,
  { status: "preparing" | "waiting-for-opensteer" | "ready" }
>;

/**
 * A Cloud Computer being set up, step by step. `/` shows it while it opens nothing else, and
 * opens Opensteer once it's on (`portalHost` names that address); its own page shows it too.
 */
export function cloudComputerSetupBody(input: {
  readonly account: CloudComputerPageAccount | null;
  readonly computer: Setting;
  /** The website's address, on the page `/` shows: next time it opens Opensteer by itself. */
  readonly portalHost?: string;
  readonly refusal?: CloudComputerRefusal | null;
  readonly notice?: string | null;
  /** Asks for the first task meanwhile, kept in this tab under `key` until Opensteer opens. */
  readonly firstTask?: { readonly key: string; readonly nonce: string; readonly statePath: string };
}): string {
  if (input.firstTask) return firstTaskBody({ ...input, firstTask: input.firstTask });
  const opensHere = input.portalHost !== undefined;
  return frame({
    step: 2,
    title: "Setting up your Cloud Computer",
    description: opensHere
      ? "Opensteer opens here when it’s ready."
      : `${cloudWords("cloud.step.machineDetail")} ${cloudWords("cloud.web.preparing.refresh")}`,
    content: `${renewalNotice(input.computer)}${alert(input.refusal ?? null)}${note(input.notice ?? null)}${setupProgress(input.computer)}<p class="fine">${escapeHtml(
      opensHere
        ? `You can close this tab. Next time, ${input.portalHost} opens it for you.`
        : cloudWords("cloud.preparing.footer"),
    )}</p>`,
    ...(input.account
      ? {
          foot: {
            start: identity({
              email: input.account.email,
              switchAction: input.account.signOutAction,
            }),
          },
        }
      : {}),
  });
}

/** `zoneWords` for the browser, which alone knows the person's zone. */
export const zoneWordsScript =
  '(zone)=>{const city=/^(?!Etc\\/)[A-Za-z]+\\/(?:[^/]+\\/)?([^/]+)$/u.exec(zone)?.[1];return city?city.replaceAll("_"," ")+" time":zone}';

const firstTasks = [
  ["cloud.first.follow", "cloud.first.followDetail", "cloud.first.followText"],
  ["cloud.first.project", "cloud.first.projectDetail", "cloud.first.projectText"],
] as const satisfies readonly (readonly CloudComputerCopyId[])[];

/**
 * The page while the computer is made, with something to do on it. It asks how things stand
 * instead of loading itself again, which would take the words from under the person's fingers.
 */
function firstTaskBody(input: {
  readonly account: CloudComputerPageAccount | null;
  readonly computer: Setting;
  readonly firstTask: { readonly key: string; readonly nonce: string; readonly statePath: string };
}): string {
  const { key, nonce, statePath } = input.firstTask;
  const page = frame({
    title: cloudWords("cloud.first.title"),
    description: cloudWords("cloud.first.keep"),
    content: `${renewalNotice(input.computer)}<div class="first-task"><label class="field field--text"><textarea id="job" autocomplete="off" rows="4" maxlength="2000" aria-label="${escapeHtml(cloudWords("cloud.first.title"))}" placeholder="${escapeHtml(cloudWords("cloud.first.placeholder"))}"></textarea></label>${firstTasks
      .map(
        ([title, detail, text]) =>
          `<button class="idea" type="button" data-text="${escapeHtml(cloudWords(text))}"><span class="row__title">${escapeHtml(cloudWords(title))}</span><span class="row__detail">${escapeHtml(cloudWords(detail))}</span></button>`,
      )
      .join(
        "",
      )}<p class="fine" id="limit" role="status" hidden>${escapeHtml(cloudWords("cloud.first.full"))}</p></div>
      <h2 class="section-title">${escapeHtml(cloudWords("cloud.preparing.title"))}</h2><div id="making" role="status">${setupProgress(input.computer)}</div><p class="fine" id="retry" role="status" hidden>${escapeHtml(cloudWords("cloud.first.retry"))}</p><p class="fine">${escapeHtml(cloudWords("cloud.step.machineDetail"))}</p><noscript><meta http-equiv="refresh" content="5;url=/"></noscript>`,
    ...(input.account
      ? {
          foot: {
            start: identity({
              email: input.account.email,
              switchAction: input.account.signOutAction,
            }),
          },
        }
      : {}),
  });
  return `${page}<script nonce="${escapeHtml(nonce)}">
    const [box, limit, making, retry] = ["job", "limit", "making", "retry"].map((id) => document.getElementById(id));
    const key = ${JSON.stringify(key)};
    const zoneWords = ${zoneWordsScript};
    const clear = () => {
      box.value = "";
      try { sessionStorage.removeItem(key); } catch {}
      if (location.hash?.startsWith("#job=")) history.replaceState(history.state, "", location.pathname + location.search);
    };
    document.querySelector(".identity form")?.addEventListener("submit", clear);
    const keep = () => { try { sessionStorage.setItem(key, box.value); } catch {} };
    try { box.value = sessionStorage.getItem(key) || ""; } catch {}
    box.addEventListener("input", () => { limit.hidden = true; keep(); });
    for (const idea of document.querySelectorAll(".idea"))
      idea.addEventListener("click", () => {
        // Below what is written, never in its place, and once.
        const zone = zoneWords(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
        const text = idea.dataset.text.replace("{zone}", zone);
        const written = box.value.trimEnd();
        const both = written ? written + "\\n\\n" + text : text;
        const there = box.value.includes(text.trimEnd());
        limit.hidden = there || both.length <= box.maxLength;
        if (!there && limit.hidden) {
          box.value = both;
          keep();
        }
        box.focus();
        box.setSelectionRange(box.value.length, box.value.length);
      });
    let misses = 0;
    const look = async () => {
      let state = null;
      try {
        const response = await fetch(${JSON.stringify(statePath)}, { cache: "no-store", credentials: "same-origin", headers: { "x-opensteer-first-task": key }, signal: AbortSignal.timeout?.(15000) });
        if (response.ok) state = await response.json();
      } catch {}
      if (state?.signedOut) clear();
      if (state && !state.making) return location.replace("/");
      if (state && making.innerHTML !== state.making) making.innerHTML = state.making;
      misses = state ? 0 : misses + 1;
      retry.hidden = misses < 3;
      setTimeout(look, 5000);
    };
    setTimeout(look, 5000);
  </script>`;
}

/** The Account's preparation steps, or where a computer that reports none stands. */
export function setupProgress(computer: Setting): string {
  const steps: readonly CloudComputerPreparationStep[] =
    computer.status === "preparing" && computer.steps?.length
      ? computer.steps
      : [
          { id: "payment", state: "done" },
          { id: "machine", state: computer.status === "preparing" ? "current" : "done" },
          {
            id: "opensteer",
            state:
              computer.status === "preparing"
                ? "pending"
                : computer.status === "ready"
                  ? "done"
                  : "current",
          },
          ...(computer.status === "ready" ? [{ id: "claim", state: "current" } as const] : []),
        ];
  return `<ol class="progress">${steps
    .filter((step) => !computer.given || step.id !== "payment")
    .map(
      (step) =>
        `<li data-state="${step.state === "current" ? "active" : step.state}">${escapeHtml(cloudComputerStepLabel(step.id))}${step.state === "failed" ? ` · ${escapeHtml(cloudWords("cloud.step.failed"))}` : ""}</li>`,
    )
    .join("")}</ol>`;
}

/** The browser can return before the Account hears the result of this checkout. */
export function cloudComputerPaymentBody(account: CloudComputerPageAccount): string {
  return page({
    account,
    title: "Checking your payment",
    description: "Waiting for confirmation from Stripe.",
    content: note(cloudWords("cloud.web.preparing.refresh")),
  });
}

/** `{portal}/cloud-computer/checkout`: the price once more and one button that buys it. */
export function cloudComputerCheckoutBody(input: {
  readonly account: CloudComputerPageAccount;
  readonly plan: Plan;
  readonly requestId: string;
  readonly renew?: string;
  /** Opensteer moved off the computer this restarts, and moves back to it. */
  readonly returns?: boolean;
  readonly nonce?: string;
  readonly refusal: CloudComputerRefusal | null;
}): string {
  const personal = input.plan.personalLinux;
  const clock =
    personal && !input.renew && input.nonce
      ? `<p class="fine">${escapeHtml(cloudWords("cloud.personal.clock", { zone: "UTC" })).replace("UTC", '<span id="schedule-zone">UTC</span>')}</p>
        <input type="hidden" name="timeZone" id="checkout-zone" value="UTC">
        <script nonce="${escapeHtml(input.nonce)}">
          try {
            const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
            if (zone && zone.includes("/")) {
              document.getElementById("checkout-zone").value = zone;
              document.getElementById("schedule-zone").textContent = zone;
            }
          } catch {}
        </script>`
      : "";
  const approval = input.renew
    ? `<input type="hidden" name="renew" value="${escapeHtml(input.renew)}">${personal ? '<input type="hidden" name="personalLinux" value="1">' : ""}`
    : personal
      ? `<label class="consent"><input type="checkbox" name="personalLinux" value="1" required aria-describedby="personal-linux-access"><span>${escapeHtml(cloudWords("cloud.personal.consent"))}</span></label>
        <p id="personal-linux-access" class="fine">${escapeHtml(cloudWords("cloud.personal.access"))}</p>`
      : "";
  return page({
    account: input.account,
    title: cloudWords(input.renew ? "cloud.plan.restart" : "cloud.web.checkout.title"),
    description: cloudWords("cloud.web.checkout.detail"),
    content: `${alert(input.refusal)}${price(input.plan)}${input.renew ? note(cloudWords(input.returns ? "cloud.plan.restartReturns" : "cloud.plan.restartDetail")) : changes(personal, input.plan.browser)}
    <form class="form" id="checkout" method="post" action="${cloudComputerCheckoutPortalPath}"><input type="hidden" name="requestId" value="${escapeHtml(input.requestId)}">
      ${input.renew ? "" : '<input type="hidden" name="copyAhead" value="1">'}
      ${approval}${clock}
    </form>`,
    end: `<a class="btn btn--ghost" href="${cloudComputerPortalPath}">${escapeHtml(cloudWords("cloud.web.checkout.back"))}</a><button class="btn btn--primary" form="checkout" type="submit">${escapeHtml(cloudWords("cloud.checkout"))}</button>`,
  });
}

export function cloudComputerUnavailableBody(): string {
  return statusPageBody({
    action: { href: "/", label: "Back" },
    detail: cloudWords("cloud.web.unavailable.detail"),
    mark: "server",
    title: cloudWords("cloud.web.unavailable.title"),
    tone: "warn",
  });
}

/**
 * What to do next after a refusal: from the Account's reason code where it has one, else
 * from the store's error code and sentence.
 */
export function cloudComputerRefusal(
  code: string,
  message: string,
  reason?: string,
): CloudComputerRefusal {
  const parsed = CloudComputerReasonCodeSchema.safeParse(reason);
  const known: CloudComputerReasonCode | undefined = parsed.success ? parsed.data : undefined;
  const sentence = cloudComputerReasonSentence(known) ?? message;
  const fromReason = cloudComputerReasonNext(known);
  if (fromReason) return { sentence, next: fromReason };
  const next: CloudComputerCopyId =
    code === "unavailable"
      ? "cloud.web.next.unavailable"
      : /checkout in progress/iu.test(message)
        ? "cloud.web.next.inProgress"
        : /already (?:has|have) a Cloud Computer/iu.test(message)
          ? "cloud.web.next.subscribed"
          : /expired/iu.test(message)
            ? "cloud.web.next.expired"
            : "cloud.web.next.other";
  return { sentence, next: cloudWords(next) };
}
