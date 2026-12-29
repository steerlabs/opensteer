import type {
  CloudComputerPreparationStep,
  CloudComputerReasonCode,
  LinuxWorkspace,
} from "./cloud-computers.js";

// A suspended computer can still have a Linux disk, even though only a ready
// computer reports its workspace. Keep the warning conditional on every path.
const linuxErasure =
  "If your Cloud Computer includes a Linux workspace (Ubuntu), its files, installed software and extra computers are deleted too.";
const linuxDeletionWarning = `${linuxErasure} Save any work you need to another computer first.`;
const deletionBilling =
  "The Cloud Computer’s subscription is cancelled, normally within a minute, and won’t renew. The rest of the period already paid isn’t refunded. If Stripe can’t be reached, Opensteer keeps cancelling until Stripe confirms, and if a renewal is charged in that time, Opensteer refunds it.";
/** The machines' provider can bring a deleted disk snapshot back for that long. */
const copiesGone = "Copies are gone for good within three days.";
const deletionDetails = `${deletionBilling} Opensteer deletes the computer, its disk, including its browser profiles and tasks, and its backups. ${copiesGone} It also deletes the payment details kept with Stripe for its subscription. Stripe keeps its own records of past payments. This can’t be undone.`;

/**
 * Every word the Opensteer Cloud Computer screens show, by stable id. Web, desktop, phone
 * and the Opensteer website all read these, so they say the same thing; this module is the
 * source, kept here so both the apps and the Account service can import it.
 * `{name}` marks a value filled in by `cloudWords`. A price is never written here: it
 * comes from the plan the Account returns.
 */
export const cloudComputerCopy = {
  "cloud.title": "Opensteer Cloud Computer",
  "cloud.shortTitle": "Cloud Computer",
  "cloud.personal.lead": "Your own Ubuntu computer for tasks, projects and apps.",
  "cloud.personal.install": "Install your own software",
  "cloud.personal.installDetail":
    "Your projects, apps and AI sign-ins stay on this computer when it sleeps.",
  "cloud.personal.changes":
    "If Opensteer runs on one of your computers, everything in it is copied to your Cloud Computer while you work: tasks, messages, automations, connected apps and your agents’ files. You switch when you like, in Devices. Sign in to your AI accounts once on your Cloud Computer.",
  "cloud.personal.consent":
    "Set up and start my Ubuntu computer after checkout. Allow my Opensteer agents to run tasks and commands and read and change files there.",
  "cloud.personal.access":
    "You can install software as an administrator. SSH and extra computers are off by default. Scheduled work can wake this computer. Running time can cost money.",
  "cloud.personal.clock": "This computer’s clock starts in {zone}.",
  "cloud.personal.ai": "Set up AI",
  "cloud.personal.open": "Open Opensteer",
  "cloud.personal.devices": "Manage devices",
  "cloud.personal.devicesDetail": "Connect another computer or change what agents can use on it.",
  "cloud.personal.retry": "Retry setup",
  "cloud.personal.retryDetail": "Give Opensteer access to your Ubuntu computer to finish setup.",
  "cloud.personal.retryConfirm":
    "Allow your agents to run tasks and commands and read and change files on this computer. The Linux account can install software as an administrator.",
  "cloud.personal.ready":
    "Choose AI in a new task or open Settings → AI to sign in on this computer.",
  "cloud.personal.power": "Power and access",
  "cloud.personal.wake": "Wake computer",
  "cloud.personal.start": "Start computer",
  "cloud.personal.stop": "Shut down",
  "cloud.personal.stopQuestion": "Shut down your Cloud Computer?",
  "cloud.personal.stopDetail":
    "Save your work first. Shutting down closes apps and SSH sessions. Unsaved work will be lost. Your files and installed apps stay on disk. Tasks on this computer will wait until you start it again.",
  "cloud.personal.sleepStopDetail":
    "Shutting down discards any work still in memory. To save it first, cancel and wake your computer. Files and installed apps stay on disk. Automatic wake stays off until you start the computer again.",
  "cloud.personal.noWake":
    "Shut down to prevent automatic wake until you start the computer again.",
  "cloud.personal.startsAnew":
    "Your computer starts anew this time. Your files are there, programs that were open are not.",
  "cloud.personal.keepRunning": "Keep computer running",
  "cloud.linux.stopWorkers":
    "Shutting down stops and erases all running extra computers. Unsaved work will be lost.",
  "cloud.personal.canSleep":
    "You can still use Opensteer and your other devices when this computer sleeps.",
  "cloud.personal.stayStopped":
    "Tasks on this computer wait until you start it again. You can still use Opensteer and your other devices.",
  "cloud.personal.suspend":
    "Suspend Opensteer and stop all work on this Cloud Computer. To keep your other devices connected, choose Shut down instead.",
  "cloud.personal.suspendConfirm":
    "This stops running work, closes sessions and erases all extra computers. Saved files and installed apps stay on disk. You can lose unsaved work. Connected agents lose access until you resume.",
  "cloud.personal.delete":
    "Your Ubuntu computer, its installed apps, files and extra computers will be deleted. Save any work you need to another computer first.",
  "cloud.plan.restart": "Restart subscription",
  "cloud.plan.restartDetail":
    "Restart billing for your existing Cloud Computer. Your computer and saved files stay in place.",
  "cloud.plan.restartReturns":
    "Restart billing for your existing Cloud Computer. When it’s ready, you choose when Opensteer moves back to it with your tasks and automations.",
  "cloud.personal.awake.ssh":
    "An SSH connection is keeping your computer awake. Close any SSH sessions you’re done using.",
  "cloud.personal.awake.program":
    "A program is keeping your computer awake. Check for background apps or services that are still running.",
  "cloud.personal.awake.named":
    "{program} is keeping your computer awake. The computer can sleep once it’s done or closed.",
  "cloud.personal.awake.container":
    "A Docker container is keeping your computer awake. Stop it when you’re done to let your computer sleep.",
  "cloud.personal.awake.keep-running":
    "Automatic sleep is disabled on your computer. You can still shut it down manually.",
  "cloud.personal.awake.opensteer":
    "Opensteer hasn’t confirmed the computer is idle. Check for running tasks and watches.",
  "cloud.personal.awake.unconfirmed":
    "Your computer couldn’t check for activity. It will stay awake to protect your work.",
  "cloud.linux.awake.ssh":
    "An SSH connection is keeping Linux awake. Close any SSH sessions you’re done using.",
  "cloud.linux.awake.program":
    "A program is keeping Linux awake. Check for background apps or services that are still running.",
  "cloud.linux.awake.named":
    "{program} is keeping Linux awake. Linux can sleep once it’s done or closed.",
  "cloud.linux.awake.container":
    "A Docker container is keeping Linux awake. Stop it when you’re done to let Linux sleep.",
  "cloud.linux.awake.keep-running":
    "A setting on Linux prevents automatic sleep. You can still stop Linux manually.",
  "cloud.linux.awake.opensteer":
    "Opensteer hasn’t confirmed it’s idle. Check for tasks and watches running on Linux.",
  "cloud.linux.awake.unconfirmed":
    "Linux couldn’t check for activity. It will stay awake to protect your work.",
  "cloud.lead": "Your Opensteer, always on in the cloud.",
  "cloud.point.awake.title": "Works while your computer sleeps",
  "cloud.point.awake.detail":
    "Tasks and automations keep running. Only those that work with files on your computer need it awake.",
  "cloud.point.ip.title": "A browser of its own",
  "cloud.point.ip.detail": "Your agents can use websites there while your computer is off.",
  "cloud.point.backup.title": "A saved copy every day",
  "cloud.point.backup.detail":
    "If something breaks, Opensteer support can bring back its files and apps as they were in that copy.",
  "cloud.point.mac.title": "Your computer can join it",
  "cloud.point.mac.detail":
    "Add your computer as one of its devices, with its own browser and apps.",
  "cloud.price": "{price} a {interval}",
  "cloud.priceOnce": "{price}",
  "cloud.priceDetail": "Opensteer bills you through Stripe. Cancel any time.",
  "cloud.notForSale": "Not available yet",
  "cloud.notForSaleDetail": "Opensteer isn’t setting up new Cloud Computers right now.",
  "cloud.changes.title": "What changes",
  "cloud.changes.detail":
    "If Opensteer runs on one of your computers, everything in it is copied to your Cloud Computer while you work: tasks, messages, automations, connected apps and your agents’ files. You switch when you like, in Devices. Sign in to your sites and AI accounts once on your Cloud Computer.",
  "cloud.checkout": "Continue to checkout",
  "cloud.checkoutWeb": "Set up on the web",
  "cloud.checkoutWebDetail":
    "Set up your Cloud Computer on the Opensteer website, then come back here. This page updates by itself.",
  "cloud.checkoutWebAddress": "Opensteer website",
  "cloud.checkoutWaiting.title": "Finish checkout in your browser",
  "cloud.checkoutWaiting.detail":
    "This page updates when your Cloud Computer starts setting up. You can close it and come back.",
  "cloud.checkoutAgain": "Open checkout again",
  "cloud.notNow": "Not now",
  "cloud.preparing.title": "Preparing your Cloud Computer",
  "cloud.step.machine": "Setting up your computer",
  "cloud.step.machineDetail": "Usually a few minutes.",
  "cloud.step.ready": "Ready",
  "cloud.preparing.footer": "You can close this. It keeps going, and this page shows where it is.",
  "cloud.failed.title": "Setup didn’t finish",
  "cloud.failed.support": "Contact support",
  "cloud.setup.failed":
    "Opensteer couldn’t finish setting up this Cloud Computer. Contact support.",
  "cloud.setup.notVerified": "Opensteer couldn’t verify this computer. Contact support.",
  "cloud.setup.address": "The Cloud Computer’s address isn’t ready. Try again in a moment.",
  "cloud.setup.link":
    "Opensteer couldn’t add this Cloud Computer to your account. Contact support.",
  "cloud.setup.timeout": "Your Cloud Computer took too long to set up. Contact support.",
  "cloud.setup.opensteerElsewhere":
    "Opensteer already runs on another computer of yours and stays there, unchanged. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
  "cloud.setup.opensteerOnAnotherComputer":
    "Another computer took over Opensteer, so this Cloud Computer isn’t holding it. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
  "cloud.setup.opensteerCancelled":
    "Moving Opensteer to this Cloud Computer was cancelled, so it isn’t holding Opensteer. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
  "cloud.move.waiting":
    "It’s ready. Opensteer goes on running where it is until you switch, in Devices.",
  /** On the Account's own pages: a released app still promises a move by itself. */
  "cloud.move.update":
    "If Opensteer on that computer says that the move starts automatically, it’s an earlier version. Move from Devices, or update it.",
  /** Beside it wherever payment may be named. */
  "cloud.move.paying": "Your subscription has started, so you pay for it meanwhile.",
  "cloud.ready.title": "Cloud Computer is ready",
  "cloud.ready.open": "Open it",
  "cloud.ready.start": "Start",
  "cloud.ready.reconnect": "Connect your agents again",
  "cloud.ready.thisMac": "Add this computer as a device",
  "cloud.ready.thisMacDetail":
    "Your agents can then use this computer’s browser and apps from the Cloud Computer.",
  "cloud.ready.notListed":
    "It isn’t in your Opensteer list yet. It appears there once your account has set it up for you.",
  "cloud.status.title": "Status",
  "cloud.status.running": "Running",
  "cloud.status.preparing": "Setting up",
  "cloud.status.suspended": "Suspended",
  "cloud.status.attention": "Needs attention",
  "cloud.status.not-responding": "Not responding",
  "cloud.address": "Address",
  "cloud.copy": "Copy",
  "cloud.copied": "Copied",
  "cloud.ip.title": "Browser IP",
  "cloud.ip.assigned": "Assigned",
  "cloud.ip.assignedDetail": "Sites see one steady address for this computer.",
  "cloud.ip.pending": "Not set up yet",
  "cloud.ip.pendingDetail":
    "This computer has no browser until then. Agents can browse on your other computers.",
  "cloud.ip.paused": "Browsing unavailable",
  "cloud.ip.pausedDetail":
    "Its Browser IP isn’t available. Opensteer keeps trying and waits for this IP before loading pages.",
  "cloud.plan.title": "Plan",
  "cloud.plan.manage": "Manage billing",
  "cloud.plan.manageWeb": "Manage billing on the Opensteer website.",
  "cloud.suspend": "Suspend",
  "cloud.suspending": "Suspending…",
  "cloud.suspend.detail": "Agents can’t use it while it’s suspended. Save your work first.",
  "cloud.suspend.title": "Suspend Cloud Computer?",
  "cloud.suspend.body":
    "Running work stops. Connected agents get “not available” until you resume. If your Cloud Computer includes a Linux workspace (Ubuntu), your saved files and installed software stay on disk. Its sessions end and its extra computers are erased. You can lose unsaved work.",
  "cloud.resume": "Resume",
  "cloud.resuming": "Resuming…",
  "cloud.delete": "Delete Cloud Computer",
  "cloud.deleting": "Deleting…",
  "cloud.delete.title": "Delete Cloud Computer?",
  "cloud.delete.body": `${linuxDeletionWarning} ${deletionDetails}`,
  "cloud.delete.linux": linuxDeletionWarning,
  "cloud.delete.details": deletionDetails,
  "cloud.delete.billing": deletionBilling,
  // The phone's, while it offers no Cloud Computer: what is destroyed, with nothing about payment.
  "cloud.delete.app": `Opensteer deletes the computer and its disk, including its browser profiles and tasks, and its backups. ${copiesGone} This can’t be undone.`,
  "cloud.delete.typeToConfirm": "Type delete to confirm",
  "cloud.delete.word": "delete",
  "cloud.delete.confirm": "Delete",
  "cloud.deleted": `Your Cloud Computer was deleted. ${copiesGone}`,
  "cloud.deleted.linux":
    "This includes any Linux workspace (Ubuntu) it had, with its files and extra computers.",
  "cloud.account.signedOut": "Sign in to your Opensteer account to set up a Cloud Computer.",
  "cloud.account.signIn": "Sign in",
  "cloud.account.unreachable": "We couldn’t reach Opensteer. Try again in a moment.",
  "cloud.account.unavailable": "Sign-in isn’t available in this version of Opensteer.",
  "cloud.account.website":
    "Sign in to your Opensteer account on the website to set up and manage your Cloud Computer.",
  "cloud.account.openWebsite": "Open the Opensteer website",
  "cloud.tryAgain": "Try again",
  "cloud.loading": "Loading…",
  "cloud.entry.title": "Opensteer Cloud Computer",
  "cloud.entry.detail": "Keep agents working while your computer sleeps",
  "cloud.entry.here": "Its status and address",
  "cloud.entry.running": "Running · {address}",
  "cloud.notNowDetail": "This won’t be suggested again for two weeks.",
  "cloud.asleep.link": "Keep agents working while your computer sleeps",
  "cloud.web.title": "Opensteer Cloud Computer · Opensteer",
  "cloud.web.signIn": "Sign in to continue",
  "cloud.web.useIt": "Open Opensteer on your phone or computer to use it.",
  "cloud.web.checkout.title": "Set up your Cloud Computer",
  "cloud.web.checkout.detail": "You pay on Stripe, then come back here while it’s set up.",
  "cloud.web.checkout.back": "Back",
  "cloud.web.preparing.refresh": "This page checks again by itself every few seconds.",
  "cloud.web.deleted.detail": "You can set up a new Cloud Computer.",
  "cloud.web.checkout.paid": "Payment confirmed.",
  "cloud.deletion.copies": copiesGone,
  "cloud.deletion.computer": "Computer and disk deleted",
  "cloud.deletion.backups": "Backups made impossible to open",
  "cloud.deletion.storage": "Stored backup data removed",
  "cloud.deletion.done": "{fact} — Done {date}",
  "cloud.deletion.pending": "{fact} — Pending since {date}",
  "cloud.web.unavailable.title": "Cloud Computers aren’t available",
  "cloud.web.unavailable.detail": "This Opensteer account doesn’t offer Cloud Computers yet.",
  "cloud.web.next.unavailable": "Try again later. Nothing was charged.",
  "cloud.web.next.inProgress":
    "Finish the checkout you already started. If you closed it, it expires within a day and you can start again.",
  "cloud.web.next.subscribed": "You already have one. Manage it below.",
  "cloud.web.next.expired": "Start again to get a fresh checkout.",
  "cloud.web.next.other": "Go back to see where your Cloud Computer stands.",
  "cloud.web.manageBilling": "Manage billing on Stripe",
  "cloud.web.noBilling": "There’s no Cloud Computer subscription on this account yet.",
  "cloud.web.typeWord": "Type delete in the box to confirm.",
  "cloud.web.personal": "Your own Cloud Computer",
  "cloud.step.payment": "Payment confirmed",
  "cloud.step.opensteer": "Starting Opensteer",
  "cloud.step.claim": "Adding it to your account",
  "cloud.step.failed": "This step didn’t finish.",
  "cloud.region": "Region",
  "cloud.renews": "Renews {date}",
  "cloud.lapse.deletes": `Unless the payment is fixed, it’s deleted on {date} with its disk and saved copies, and nothing on it can be brought back. ${linuxErasure}`,
  // The phone's, while it offers no Cloud Computer: the day and what is lost, with no payment.
  "cloud.lapse.deletes.app": `It’s deleted on {date} with its disk and saved copies, and nothing on it can be brought back. ${linuxErasure}`,
  // Opensteer moved to another computer: why it is off, and how long it waits.
  "cloud.left.reason": "Opensteer moved to another computer.",
  "cloud.left.kept": `It’s kept until {date}. Restart the subscription before then and Opensteer moves back to it, with its browser and files as you left them. After that it’s deleted with its disk and saved copies, and nothing on it can be brought back. ${linuxErasure}`,
  "cloud.left.kept.app": `It’s kept until {date}. After that it’s deleted with its disk and saved copies, and nothing on it can be brought back. ${linuxErasure}`,
  "cloud.left.kept.given": `It’s kept until {date}. Resume it before then and Opensteer can move back to it, with its browser and files as you left them. After that it’s deleted with its disk and saved copies, and nothing on it can be brought back. ${linuxErasure}`,
  // An operator gave it, and nobody pays for it.
  "cloud.given": "Opensteer gave you this Cloud Computer. There is nothing to pay.",
  "cloud.given.ended": "Opensteer ended this Cloud Computer.",
  "cloud.deleting.app": "Your Cloud Computer is being deleted.",
  "cloud.reason.already-exists": "You already have a Cloud Computer.",
  "cloud.reason.account-opensteer-exists": "Opensteer already runs on another computer.",
  "cloud.reason.no-capacity":
    "There’s no room for a new Cloud Computer right now. Nothing was charged.",
  "cloud.reason.sales-not-open": "Cloud Computers aren’t on sale yet.",
  "cloud.reason.checkout-expired": "This checkout expired.",
  "cloud.reason.checkout-complete": "This checkout is already paid.",
  "cloud.reason.checkout-in-progress": "You already started a checkout.",
  "cloud.reason.checkout-unavailable": "Checkout isn’t available right now. Nothing was charged.",
  "cloud.reason.billing-web-only": "Billing is managed on the Opensteer website.",
  "cloud.reason.delete-confirmation-required": "Type delete to confirm.",
  "cloud.reason.not-found": "This Cloud Computer isn’t on your account.",
  "cloud.reason.deleted": "This Cloud Computer was deleted.",
  "cloud.reason.owner-suspended": "You suspended this Cloud Computer.",
  "cloud.reason.deletion-pending": "Deleting. This can take a few minutes.",
  "cloud.reason.not-responding":
    "Your Cloud Computer can’t be reached right now. It may be restarting.",
  "cloud.reason.bootstrap-expired": "Setup took too long to finish. Try again or contact support.",
  "cloud.next.already-exists": "You already have one. Manage it below.",
  "cloud.next.account-opensteer-exists": "To move it there, open Devices and press Switch.",
  "cloud.next.no-capacity": "Try again later.",
  "cloud.next.sales-not-open": "Try again later.",
  "cloud.next.checkout-expired": "Start again to get a fresh checkout.",
  "cloud.next.checkout-in-progress":
    "Finish the checkout you already started. If you closed it, it expires within a day and you can start again.",
  "cloud.next.checkout-unavailable": "Try again later.",
  "cloud.next.billing-problem": `Fix the payment in Manage billing. After 30 days unpaid, it’s deleted with its disk and saved copies, and nothing on it can be brought back. ${linuxErasure}`,
} as const;

export type CloudComputerCopyId = keyof typeof cloudComputerCopy;

/** Account can be reachable before the owner's Ubuntu computer is running.
 * A missing report is never evidence that it is ready, stopped or safe to start. */
export function personalLinuxStatus(workspace?: LinuxWorkspace): {
  readonly label: string;
  readonly reason: string;
  readonly tone: "good" | "neutral" | "attention";
  readonly pending?: true;
} {
  if (!workspace)
    return {
      label: "Waiting for computer status",
      reason: "Check again in a moment. Opensteer can stay open while you wait.",
      tone: "neutral",
    };
  switch (workspace.state) {
    case "available":
    case "starting":
      return {
        label:
          workspace.state === "available" ? "Setting up Ubuntu" : "Starting your Cloud Computer",
        reason: workspace.startsAnew
          ? cloudWords("cloud.personal.startsAnew")
          : "Opensteer will connect automatically. You don’t need an SSH key.",
        tone: "neutral",
        pending: true,
      };
    case "stopping":
      return {
        label: "Stopping",
        reason: "Wait for shutdown to finish.",
        tone: "neutral",
        pending: true,
      };
    case "stopped":
      return workspace.autoWake
        ? {
            label: "Sleeping",
            reason: workspace.sshWake?.grants.length
              ? "Tasks, automations and approved SSH shortcuts can wake this computer, which can cost money."
              : "Tasks and automations can wake this computer, which can cost money.",
            tone: "neutral",
          }
        : { label: "Stopped", reason: cloudWords("cloud.personal.stayStopped"), tone: "neutral" };
    case "failed":
      return {
        label: "Needs attention",
        reason: "We couldn’t confirm the state of this computer. It may still be running.",
        tone: "attention",
      };
    case "running":
      if (workspace.device === "online" && !workspace.connectionPendingUpdate)
        return { label: "Running", reason: cloudWords("cloud.personal.ready"), tone: "good" };
      if (workspace.device === "available" || workspace.device === "expired")
        return {
          label: "Finish connecting",
          reason:
            "Ubuntu is running. Review the connection in Cloud Computer settings to run tasks here.",
          tone: "attention",
        };
      if (workspace.device === "offline")
        return {
          label: "Reconnecting",
          reason: "Ubuntu is running. Tasks wait until it reconnects to Opensteer.",
          tone: "neutral",
        };
      return {
        label: "Connecting",
        reason: "Ubuntu is running. Opensteer is waiting for the computer to connect.",
        tone: "neutral",
        pending: true,
      };
  }
}

/** Account and both app settings surfaces operate on the same primary machine. */
export function personalComputerPower(workspace: LinuxWorkspace) {
  const status = personalLinuxStatus(workspace);
  const sleeping = workspace.state === "stopped" && workspace.autoWake;
  return {
    ...status,
    detail: status.tone === "good" ? cloudWords("cloud.personal.canSleep") : status.reason,
    start: cloudWords(sleeping ? "cloud.personal.wake" : "cloud.personal.start"),
    stop: cloudWords("cloud.personal.stop"),
    question: cloudWords("cloud.personal.stopQuestion"),
    warning: cloudWords(sleeping ? "cloud.personal.sleepStopDetail" : "cloud.personal.stopDetail"),
    keepRunning: cloudWords("cloud.personal.keepRunning"),
  };
}

/** Hide an old observation when another setting or newer state takes priority. */
export function linuxIdleBlockerDetail(
  workspace: LinuxWorkspace,
  personal = false,
): string | undefined {
  const { state, alwaysOn, device, idleBlocker, idleProgram, activeWorkers, idleCheckAt } =
    workspace;
  if (
    state !== "running" ||
    alwaysOn ||
    !idleBlocker ||
    activeWorkers ||
    idleCheckAt ||
    device === "connecting" ||
    device === "offline" ||
    device === "expired"
  )
    return undefined;
  const words = `cloud.${personal ? "personal" : "linux"}.awake` as const;
  return idleBlocker === "program" && idleProgram
    ? cloudWords(`${words}.named`, { program: idleProgram })
    : cloudWords(`${words}.${idleBlocker}`);
}

export function cloudWords(
  id: CloudComputerCopyId,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return cloudComputerCopy[id].replace(/\{(\w+)\}/gu, (whole, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : whole,
  );
}

/**
 * A plan's price in its own currency, with its interval: "$20.00 a month". Every
 * surface formats it here, from the plan the Account returns.
 */
export function cloudComputerPriceLine(
  plan: {
    readonly currency: string;
    readonly amountMinor: number;
    readonly interval?: "day" | "week" | "month" | "year" | undefined;
  },
  locale?: string,
): { readonly price: string; readonly line: string } {
  const format = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: plan.currency.toUpperCase(),
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  const price = format.format(plan.amountMinor / 10 ** digits);
  return {
    price,
    line: plan.interval
      ? cloudWords("cloud.price", { price, interval: plan.interval })
      : cloudWords("cloud.priceOnce", { price }),
  };
}

/** The day a computer that is off for its billing is deleted, or null while it has none. */
export function cloudComputerLapseSentence(
  computer: {
    readonly canReturn?: true | undefined;
    readonly given?: true | undefined;
    readonly lapseDeletesAt?: string | undefined;
    readonly left?: true | undefined;
  },
  day: (iso: string) => string,
): string | null {
  if (!computer.lapseDeletesAt) return null;
  if (computer.canReturn)
    return cloudWords("cloud.left.kept.given", { date: day(computer.lapseDeletesAt) });
  const words = computer.left ? "cloud.left.kept" : "cloud.lapse.deletes";
  // A given one has no subscription to restart, so only the day and what is lost.
  return cloudWords(computer.given ? `${words}.app` : words, {
    date: day(computer.lapseDeletesAt),
  });
}

/**
 * The app's own sentence for an Account reason code, or null where the Account's sentence
 * carries details the app doesn't have (an operator's note, a setup error, which billing
 * problem) and must be shown as given.
 */
export function cloudComputerReasonSentence(
  code: CloudComputerReasonCode | undefined,
): string | null {
  if (!code) return null;
  const id = `cloud.reason.${code.replace(/^cloud-computer-/u, "")}`;
  return Object.hasOwn(cloudComputerCopy, id) ? cloudWords(id as CloudComputerCopyId) : null;
}

/**
 * The claim error the Account records when the account's Opensteer keeps no lease, so it can
 * neither move onto a new Cloud Computer nor have a second one listed beside it.
 */
export const cloudComputerOpensteerStaysError =
  "The account's Opensteer keeps no lease and cannot move onto this Cloud Computer.";

/** Recorded when another computer took over or replaced this Cloud Computer's pending adoption. */
export const cloudComputerAdoptionReplacedError =
  "Another computer took over Opensteer before this Cloud Computer finished setting up.";

/** Recorded when moving Opensteer to this Cloud Computer was cancelled before setup finished. */
export const cloudComputerAdoptionCancelledError =
  "Moving Opensteer to this Cloud Computer was cancelled before setup finished.";

export function cloudComputerSetupIssue(details: string | null): string {
  switch (details) {
    case cloudComputerOpensteerStaysError:
      return cloudWords("cloud.setup.opensteerElsewhere");
    case cloudComputerAdoptionReplacedError:
      return cloudWords("cloud.setup.opensteerOnAnotherComputer");
    case cloudComputerAdoptionCancelledError:
      return cloudWords("cloud.setup.opensteerCancelled");
    case "The Cloud Computer reported a different Home identity for this generation.":
      return cloudWords("cloud.setup.notVerified");
    case "The Cloud Computer DNS operation failed.":
      return cloudWords("cloud.setup.address");
    case "Your Cloud Computer couldn’t be set up for your Account. Contact support.":
      return cloudWords("cloud.setup.link");
    case "The Cloud Computer did not become ready before its deadline.":
    case "Your Cloud Computer took too long to set up. Contact support.":
      return cloudWords("cloud.setup.timeout");
    default:
      return cloudWords("cloud.setup.failed");
  }
}

/** What to do next after a refusal with this reason code, when there is one thing to do. */
export function cloudComputerReasonNext(code: CloudComputerReasonCode | undefined): string | null {
  if (!code) return null;
  const id = `cloud.next.${code.replace(/^cloud-computer-/u, "")}`;
  return Object.hasOwn(cloudComputerCopy, id) ? cloudWords(id as CloudComputerCopyId) : null;
}

/** The words for each preparation step the Account reports, in its order. */
export function cloudComputerStepLabel(id: CloudComputerPreparationStep["id"]): string {
  return cloudWords(id === "machine" ? "cloud.step.machine" : `cloud.step.${id}`);
}
