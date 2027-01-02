import type {
  CloudComputerPreparationStep,
  CloudComputerReasonCode,
  CloudComputerView,
  LinuxWorkspace,
} from "./cloud-computers.js";
import { sharedFolderPowerWarning } from "./shared-folder.js";

export const supportEmail = "tim@opensteer.com";

// A suspended computer can still have a Linux disk, even though only a ready
// computer reports its workspace. Keep the warning conditional on every path.
const linuxErasure =
  "If your Cloud Computer includes a Linux workspace (Ubuntu), its files, installed software and extra computers are deleted too.";
const linuxDeletionWarning = `${linuxErasure} Save any work you need to another computer first.`;
const deletionBilling =
  "The Cloud Computer’s subscription is cancelled, normally within a minute, and won’t renew. The rest of the period already paid isn’t refunded. If Stripe can’t be reached, Opensteer keeps cancelling until Stripe confirms, and if a renewal is charged in that time, Opensteer refunds it.";
const saveBeforeDeleting =
  "Save your files to another computer first. Export in Settings doesn’t include Ubuntu files outside Agent home or unsent drafts. Keep the download private. Don’t share it.";
const deletionCopy =
  "We delete your Cloud Computer, its disks and their copies. This takes a while.";
const deletionPaymentDetails =
  "We ask Stripe to delete the customer record when no other subscription needs it. Stripe keeps its own records of past payments.";
const deletionDetails = `${deletionBilling} ${deletionCopy} ${deletionPaymentDetails} This can’t be undone.`;

/**
 * Every word the Opensteer Cloud Computer screens show, by stable id. Web, desktop, phone
 * and the Opensteer website all read these, so they say the same thing; this module is the
 * source, kept here so both the apps and the Account service can import it.
 * `{name}` marks a value filled in by `cloudWords`. A price is never written here: it
 * comes from the plan the Account returns.
 */
export const cloudComputerCopy = {
  "cloud.title": "Opensteer Cloud Computer",
  // The first page and what follows it, for somebody who has never been here.
  "cloud.start.title": "Your laptop is shut. Your computer is still working.",
  "cloud.start.detail":
    "Get a computer that lives on the internet and is there whenever you need it. You and your AI use it from any browser or phone.",
  "cloud.start.signIn":
    "New here? Signing in makes your account. Coming back? Use the same address.",
  /** What every app says of a computer whose person has agreed to nothing yet. */
  "cloud.agreeFirst":
    "Before you start, agree to a few points on the Opensteer website. After that it opens here too.",
  // The first task, on the page that waits for a new computer and in the computer itself.
  "cloud.first.title": "What should it do first?",
  "cloud.first.keep":
    "Write it now and keep this page open. What you write comes along when your computer opens, and you send it there.",
  "cloud.first.placeholder": "Write it as you would to a person. Leave out private details.",
  "cloud.first.follow": "Follow something for me",
  "cloud.first.followDetail": "A page with what’s new, and a fresh one every morning",
  "cloud.first.followText":
    "Make me a page with what’s new, with a link for everything. List the source links in your reply, too. Make the first page now, then a new one every morning at 7 ({zone}). It’s about ",
  "cloud.first.project": "Run a project from GitHub",
  "cloud.first.projectDetail":
    "It gets it, starts it and shows it to you. To send changes back, it needs your sign-in at GitHub.",
  "cloud.first.projectText": "Get this project from GitHub, start it and show it to me: ",
  "cloud.first.full": "There’s no room left for this example. What you wrote is unchanged.",
  "cloud.first.retry":
    "We can’t check on your computer right now. This page is still trying, and what you wrote stays here.",
  /** While it is given away: the day and optional extra-computer limit from the Account's setting. */
  "cloud.preview.free": "Free until {date}. No card.",
  "cloud.preview.terms":
    "Free until {date}. No card. Extra computers are included up to {limit} a day.",
  // Signed out: each gift ends by its own start, so no single date is named here.
  "cloud.preview.startFree": "Free during the preview. No card.",
  "cloud.preview.start":
    "Free during the preview. No card. Heavy work is included, up to {limit} a day.",
  "cloud.line.number": "You’re number {number}",
  "cloud.line.numberDetail":
    "We let a few people in at a time, so that every computer works well. When it’s your turn, we write to {email}. This page always shows your number.",
  "cloud.line.title": "We let a few people in at a time",
  "cloud.line.detail":
    "Get in line, and we write to {email} when it's your turn. Invited already? Switch account below and use the address on your invitation.",
  "cloud.line.closed": "Come back in a few days.",
  "cloud.line.join": "Get in line",
  "cloud.line.leave": "Give up my place",
  "cloud.line.here":
    "Opensteer also runs on your own Mac or Linux server today, for free. Your AI can work there while it’s awake.",
  "cloud.other.title": "This invitation is for another address",
  "cloud.other.detail":
    "You're signed in as {email}. Sign in with the address our mail came to. If Apple hides your address, use Google, if that's the address we wrote to.",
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
    "You can install software as an administrator. SSH is off by default. Scheduled work can wake this computer.",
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
  "cloud.personal.restartHelp": `Your computer isn’t answering. Choose Shut down, wait until it says Stopped (this can take a few minutes), then start it again. What’s running on it ends, and the last few seconds of saving can be missing. If that doesn’t help, write to us at ${supportEmail}.`,
  "cloud.personal.stopQuestion": "Shut down your Cloud Computer?",
  "cloud.personal.stopDetail":
    "Save your work first. Shutting down closes apps and SSH sessions. Unsaved work will be lost. Tasks on this computer will wait until you start it again.",
  "cloud.personal.sleepStopDetail":
    "Your saved files stay. You may need to reopen programs when you wake your computer. Shutting down discards any work still in memory and turns off automatic wake until you start the computer again.",
  "cloud.personal.noWake":
    "Shut down to prevent automatic wake until you start the computer again.",
  "cloud.personal.startsAnew":
    "Your computer starts anew this time. Programs that were open have closed.",
  "cloud.personal.keepRunning": "Keep computer running",
  "cloud.linux.stopWorkers":
    "Shutting down stops and erases all running extra computers. Unsaved work will be lost.",
  "cloud.personal.stopSandboxes":
    "Shutting down stops running sandboxes and closes their open programs. Sleeping sandboxes stay asleep, and saved files stay.",
  "cloud.personal.canSleep":
    "You can still use Opensteer and your other devices when this computer sleeps.",
  "cloud.personal.stayStopped":
    "Tasks on this computer wait until you start it again. You can still use Opensteer and your other devices.",
  "cloud.personal.suspend":
    "Suspend Opensteer and stop all work on this Cloud Computer. To keep your other devices connected, choose Shut down instead.",
  "cloud.personal.suspendConfirm":
    "This stops running work, closes sessions and erases any extra computers. You can lose unsaved work. Connected agents lose access until you resume.",
  "cloud.personal.suspendConfirmSandboxes":
    "This stops running work, closes sessions and stops running sandboxes. Sleeping sandboxes stay asleep, and saved files stay. You can lose unsaved work. Connected agents lose access until you resume.",
  // For a computer that has no extra ones.
  "cloud.personal.suspendConfirmAlone":
    "This stops running work and closes sessions. You can lose unsaved work. Connected agents lose access until you resume.",
  "cloud.personal.delete":
    "Your Ubuntu computer, its installed apps, files and extra computers will be deleted. Save any work you need to another computer first.",
  "cloud.personal.deletePlan":
    "Your main computer, its installed apps, files and sandboxes will be deleted. Save any work you need to another computer first.",
  "cloud.personal.deletePlanAlone":
    "Your main computer, its installed apps and files will be deleted. Save any work you need to another computer first.",
  "cloud.plan.restart": "Restart subscription",
  "cloud.plan.restartDetail": "Restart billing for your existing Cloud Computer.",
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
  "cloud.point.backup.title": "A saved copy of each disk",
  "cloud.point.backup.detail":
    "Opensteer saves copies of its disks, but can’t promise to bring anything back from one. Keep a copy of important work elsewhere, too.",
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
  "cloud.address": "Opensteer web address",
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
    "Running work stops. Connected agents get “not available” until you resume. If your Cloud Computer includes a Linux workspace (Ubuntu), its sessions end and its extra computers are erased. You can lose unsaved work.",
  "cloud.resume": "Resume",
  "cloud.resuming": "Resuming…",
  "cloud.delete": "Delete Cloud Computer",
  "cloud.deleting": "Deleting…",
  "cloud.delete.title": "Delete Cloud Computer?",
  "cloud.delete.body": `${linuxDeletionWarning} ${deletionDetails}`,
  "cloud.delete.saveFirst": saveBeforeDeleting,
  "cloud.delete.given": `${saveBeforeDeleting} ${deletionCopy} This can’t be undone. Your Opensteer account stays.`,
  "cloud.delete.givenWithAccount": deletionCopy,
  "cloud.delete.linux": linuxDeletionWarning,
  "cloud.delete.details": deletionDetails,
  "cloud.delete.billing": deletionBilling,
  "cloud.delete.paymentDetails": deletionPaymentDetails,
  // The phone's, while it offers no Cloud Computer: what is destroyed, with nothing about payment.
  "cloud.delete.app": `${deletionCopy} This can’t be undone.`,
  "cloud.delete.typeToConfirm": "Type delete to confirm",
  "cloud.delete.word": "delete",
  "cloud.delete.confirm": "Delete",
  "cloud.deleted":
    "Your Cloud Computer was deleted. Removing its disks and their copies takes a while.",
  "cloud.deleted.given":
    "Your Cloud Computer was deleted. Removing its disks and their copies takes a while. Your Opensteer account stays.",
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
  "cloud.web.guest": "Please use the website for now.",
  "cloud.web.checkout.title": "Set up your Cloud Computer",
  "cloud.web.checkout.detail": "You pay on Stripe, then come back here while it’s set up.",
  "cloud.web.checkout.back": "Back",
  "cloud.web.preparing.refresh": "This page checks again by itself every few seconds.",
  "cloud.web.deleted.detail": "You can set up a new Cloud Computer.",
  "cloud.web.checkout.paid": "Payment confirmed.",
  "cloud.deletion.copies": deletionCopy,
  "cloud.deletion.computer": "Computer and disk deleted",
  "cloud.deletion.backups": "Copy deletion requested",
  "cloud.deletion.storage": "Backup cleanup on our side",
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
  "cloud.lapse.deletes": `Unless the payment is fixed, we can delete the computer, its disks and their copies from {date}. This takes a while. You can’t count on getting anything back. ${linuxErasure}`,
  // The phone's, while it offers no Cloud Computer: the day and what is lost, with no payment.
  "cloud.lapse.deletes.app": `We can delete the computer, its disks and their copies from {date}. This takes a while. You can’t count on getting anything back. ${linuxErasure}`,
  // Opensteer moved to another computer: why it is off, and how long it waits.
  "cloud.left.reason": "Opensteer moved to another computer.",
  "cloud.left.kept": `It’s kept until {date}. Restart the subscription before then and Opensteer moves back to it, with whatever {kept} are still on it. After that, we can delete the computer, its disks and their copies. This takes a while. You can’t count on getting anything back. ${linuxErasure}`,
  "cloud.left.kept.app": `It’s kept until {date}. After that, we can delete the computer, its disks and their copies. This takes a while. You can’t count on getting anything back. ${linuxErasure}`,
  "cloud.left.kept.given":
    "Resume is only available during free use. If you resume, Opensteer can move back to it, with whatever {kept} are still on it. You can ask for your files until {date}. After that, we can delete the computer, its disks and their copies. This takes a while.",
  "cloud.given.removal":
    "It’s kept until {date}. After that, we can delete the computer, its disks and their copies. This takes a while.",
  // The website's, for one whose Opensteer moved to another computer.
  "cloud.given.leftRemoval":
    "We keep it until {date}, and longer if you haven’t told us in writing that you have your files. After that, we can delete the computer, its disks and their copies. This takes a while.",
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
  "cloud.reason.deletion-pending":
    "Deleting. Your computer and its disks go first. Some copies are removed by hand within a few days.",
  "cloud.reason.not-responding": `Your computer isn’t answering. If it isn’t back in a few minutes, write to us at ${supportEmail}. We answer as soon as we can; at night that can be the next morning.`,
  "cloud.reason.bootstrap-expired": "Setup took too long to finish. Try again or contact support.",
  "cloud.next.already-exists": "You already have one. Manage it below.",
  "cloud.next.account-opensteer-exists": "To move it there, open Devices and press Switch.",
  "cloud.next.no-capacity": "Try again later.",
  "cloud.next.sales-not-open": "Try again later.",
  "cloud.next.checkout-expired": "Start again to get a fresh checkout.",
  "cloud.next.checkout-in-progress":
    "Finish the checkout you already started. If you closed it, it expires within a day and you can start again.",
  "cloud.next.checkout-unavailable": "Try again later.",
  "cloud.next.billing-problem": `Fix the payment in Manage billing. After 30 days unpaid, we can delete the computer, its disks and their copies. This takes a while. You can’t count on getting anything back. ${linuxErasure}`,
} as const;

export type CloudComputerCopyId = keyof typeof cloudComputerCopy;

/** A time zone in a sentence: "New York time", or its own name where it has no city. */
export function zoneWords(timeZone: string): string {
  const city = /^(?!Etc\/)[A-Za-z]+\/(?:[^/]+\/)?([^/]+)$/u.exec(timeZone)?.[1];
  return city ? `${city.replaceAll("_", " ")} time` : timeZone;
}

/** Account can be reachable before the owner's Ubuntu computer is running.
 * A missing report is never evidence that it is ready, stopped or safe to start. */
export function personalLinuxStatus(
  workspace?: LinuxWorkspace,
  canRestart = false,
): {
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
      if (workspace.trafficToday?.rest) return { label: "Stopped", reason: "", tone: "neutral" };
      return workspace.autoWake
        ? {
            label: "Sleeping",
            reason: workspace.sshWake?.grants.length
              ? "Tasks, automations and approved SSH shortcuts can wake this computer."
              : "Tasks and automations can wake this computer.",
            tone: "neutral",
          }
        : { label: "Stopped", reason: cloudWords("cloud.personal.stayStopped"), tone: "neutral" };
    case "failed": {
      if (workspace.noMachine && !workspace.trafficToday?.rest)
        return {
          label: "Waiting for a computer",
          reason:
            "No computer is free at Google right now. Yours is off. Your saved files stay on disk. We’ll start it as soon as one is free.",
          tone: "neutral",
          pending: true,
        };
      // Only the row with both power controls can offer this sequence. A status summary
      // can appear on the same screen, and a traffic pause can take Start away.
      const single = workspace.workerLimit === 0 && workspace.activeWorkers === 0;
      return {
        label: "Needs attention",
        reason: !single
          ? cloudWords("cloud.reason.not-responding")
          : canRestart && !workspace.trafficToday?.rest && !sharedFolderPowerWarning(workspace)
            ? cloudWords("cloud.personal.restartHelp")
            : "",
        tone: "attention",
      };
    }
    case "running":
      if (workspace.device === "online" && !workspace.connectionPendingUpdate)
        return { label: "Running", reason: cloudWords("cloud.personal.ready"), tone: "good" };
      if (
        !workspace.connectionPendingUpdate &&
        (workspace.device === "available" || workspace.device === "expired")
      )
        return {
          label: "Finish connecting",
          reason:
            "Ubuntu is running. To try connecting again, choose Retry setup in Cloud Computer settings or on the Opensteer website.",
          tone: "attention",
        };
      if (workspace.device === "offline")
        return {
          label: "Reconnecting",
          reason: "Tasks wait until your computer answers again.",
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
export function personalComputerPower(workspace: LinuxWorkspace, canRestart = false) {
  const status = personalLinuxStatus(workspace, canRestart);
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

/**
 * What suspending ends. Extra computers are named unless this one is known to have none: its
 * workspace says so, or it was given and no Opensteer ever ran on it. An unread workspace still
 * warns.
 */
export function cloudComputerSuspendWarning(computer: CloudComputerView): string {
  const workspace = computer.status === "ready" ? computer.workspace : undefined;
  const risk = sharedFolderPowerWarning(workspace);
  if (workspace?.plan) {
    const hasSandboxes =
      workspace.plan.sandbox.included > 0 ||
      workspace.activeWorkers > 0 ||
      Boolean(workspace.plan.sandboxes?.length);
    const warning = cloudWords(
      hasSandboxes
        ? "cloud.personal.suspendConfirmSandboxes"
        : "cloud.personal.suspendConfirmAlone",
    );
    return risk ? `${warning} ${risk}` : warning;
  }
  const alone = workspace
    ? workspace.workerLimit === 0 && workspace.activeWorkers === 0
    : computer.given === true &&
      computer.status !== "ready" &&
      !computer.deploymentId &&
      !computer.ranBefore;
  const warning = cloudWords(
    !computer.personalLinux
      ? "cloud.suspend.body"
      : alone
        ? "cloud.personal.suspendConfirmAlone"
        : "cloud.personal.suspendConfirm",
  );
  return risk ? `${warning} ${risk}` : warning;
}

/** What shutting down stops on extra computers or sandboxes. */
export function cloudComputerStopWorkersWarning(
  workspace: LinuxWorkspace,
  personal = false,
): string {
  if (workspace.plan) return cloudWords("cloud.personal.stopSandboxes");
  return personal
    ? "Shutting down stops the extra computers and discards their unfinished work."
    : cloudWords("cloud.linux.stopWorkers");
}

/** What deleting a Cloud Computer removes from Linux / main computer. */
export function cloudComputerDeleteWarning(computer: {
  readonly personalLinux?: boolean | undefined;
  readonly workspace?: LinuxWorkspace | undefined;
}): string {
  const plan = computer.workspace?.plan;
  if (plan) {
    const hasSandboxes =
      plan.sandbox.included > 0 ||
      Boolean(computer.workspace?.activeWorkers) ||
      Boolean(plan.sandboxes?.length);
    return cloudWords(
      hasSandboxes ? "cloud.personal.deletePlan" : "cloud.personal.deletePlanAlone",
    );
  }
  return cloudWords(computer.personalLinux ? "cloud.personal.delete" : "cloud.delete.linux");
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
    sharedFolderPowerWarning(workspace) ||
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

/** The same UTC deadline on the Account page and on a device in any time zone. */
export function giftFileDeadline(iso: string, locale = "en-US"): string {
  const at = new Date(iso);
  const date = at.toLocaleDateString(locale, { dateStyle: "long", timeZone: "UTC" });
  const end = at.getUTCMilliseconds() ? 23 : at.getUTCSeconds() ? 19 : 16;
  return `${date} at ${at.toISOString().slice(11, end)} UTC`;
}

/** The day a computer that is off for its billing is deleted, or null while it has none. */
export function cloudComputerLapseSentence(
  computer: {
    readonly canReturn?: true | undefined;
    readonly given?: true | undefined;
    readonly lapseDeletesAt?: string | undefined;
    readonly left?: true | undefined;
    readonly noBrowser?: true | undefined;
    readonly ownBrowser?: true | undefined;
  },
  day: (iso: string) => string,
): string | null {
  if (!computer.lapseDeletesAt) return null;
  // Its own browser ended when Opensteer left, or it had none: only its files are as they were.
  const kept = computer.ownBrowser || computer.noBrowser ? "files" : "browser and files";
  if (computer.canReturn)
    return cloudWords("cloud.left.kept.given", { date: day(computer.lapseDeletesAt), kept });
  if (computer.given)
    return cloudWords("cloud.given.removal", { date: day(computer.lapseDeletesAt) });
  return cloudWords(computer.left ? "cloud.left.kept" : "cloud.lapse.deletes", {
    date: day(computer.lapseDeletesAt),
    kept,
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

const diskHelp = `If your agent can still answer, ask it what takes up the space. Otherwise write to us: ${supportEmail}. We answer as soon as we can.`;
export const cloudComputerDiskFull = `This computer's disk is full, so new work may not start. ${diskHelp}`;
export const cloudComputerDiskNearlyFull = `Ubuntu's disk is almost full. Less than 1 MiB free. ${diskHelp}`;
export const cloudComputerDiskWasFull = `The computer's disk was full when this ran. ${diskHelp}`;
export const diskSupport = `Write to us: ${supportEmail}. We answer as soon as we can.`;
export const homeDiskLow = `Opensteer's disk is low on space. ${diskSupport}`;
export const cloudComputerDiskFullCode = "cloud_computer_disk_full";
