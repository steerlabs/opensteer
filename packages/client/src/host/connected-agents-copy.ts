import {
  agentEndedForPersonMessage,
  chatEndedMessage,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  agentConnectionVerificationChangedMessage,
  allBrowsersAccessWarning,
  selectedBrowsersAccessWarning,
} from "@opensteer/protocol";
import { plainSentence, sentenceWith, type SentencePart } from "./sentence-parts.js";

/**
 * Every word Connected agents and agent consent show, by stable id. Web, desktop and
 * mobile all read these, so they say exactly the same thing; this module is the source.
 * `{name}` marks a value filled in by `agentWords`.
 */
export const connectedAgentsCopy = {
  "agents.settings.label": "Connected agents",
  "agents.settings.description": "ChatGPT, Claude and other agents you let use Opensteer",
  "agents.section.connected": "Connected",
  "agents.section.disconnected": "Disconnected",
  "agents.row.summary": "{summary} · {mode}",
  "agents.row.everything": "Everything",
  "agents.row.nothing": "Nothing chosen",
  "agents.row.tasks": "Tasks",
  "agents.row.profile": "{profile} profile",
  "agents.row.someProfile": "A browser profile",
  "agents.row.apps": "{count} apps",
  "agents.row.app": "1 app",
  "agents.row.plugins": "{count} plugins",
  "agents.row.plugin": "1 plugin",
  "agents.row.more": "+{count}",
  "agents.row.stopping": "Stopping…",
  "agents.row.stopped": "Disconnected",
  "agents.row.expired": "Expired",
  "agents.row.uncertain": "Check its last action",
  "agents.row.paused": "Paused · its replies are held until it’s back",
  "agents.row.unknown": "Update Opensteer to see where this stands",
  "agents.unreadable": "Couldn’t load your connected agents.",
  "agents.connect.action": "Connect an agent",
  "agents.connect.title": "Connect an agent",
  "agents.connect.hero": "Use Opensteer from the AI you already use.",
  "agents.connect.tabs": "How to connect",
  "agents.connect.tab.agent": "Agent",
  "agents.connect.tab.prompt": "Prompt",
  "agents.connect.tab.command": "Command",
  "agents.connect.tab.url": "URL",
  "agents.connect.tab.token": "Token",
  "agents.connect.tab.tokenLabel": "Access token",
  "agents.connect.back": "All agents",
  "agents.connect.more": "Other agents",
  "agents.connect.open": "Open {product}",
  "agents.connect.copy": "Copy",
  "agents.connect.copied": "Copied",
  "agents.connect.copyPrompt": "Copy prompt",
  "agents.connect.address": "Address",
  "agents.connect.command": "Command",
  "agents.connect.installLink": "Add to {product}",
  "agents.connect.installHint":
    "Paste it into your browser’s address bar, then let it open {product}.",
  "agents.connect.waiting": "Waiting for {product}…",
  "agents.connect.waitingAny": "Waiting for your agent…",
  "agents.connect.quiet": "{product} reached Opensteer, hasn’t signed in yet.",
  "agents.connect.quietUnknown": "An app reached Opensteer, hasn’t signed in yet.",
  "agents.connect.useToken": "Use a token",
  "agents.connect.useTokenInstead": "Use an access token",
  "agents.connect.arrived": "{agent} is asking to connect.",
  "agents.connect.review": "Review",
  "agents.connect.connected": "{agent} is connected.",
  "agents.connect.tryIt": "Try it",
  "agents.connect.done": "Done",
  "agents.connect.prompt.lead": "Paste this into an agent that can change its own settings.",
  "agents.connect.command.lead": "Run in your terminal, then pick your agents.",
  "agents.connect.url.lead": "Streamable HTTP · OAuth",
  "agents.connect.thisMac": "This Mac only",
  "agents.connect.thisMacDetail": "For apps on this Mac. It doesn’t work from anywhere else.",
  "agents.connect.offLocal":
    "Opensteer can’t be reached from other devices. Apps on this Mac can still connect.",
  "agents.connect.lockedOff":
    "{product} connects over the internet, so Opensteer must be reachable from anywhere.",
  "agents.connect.unreachable": "Opensteer can’t be reached from outside right now.",
  "agents.token.name": "Name",
  "agents.token.namePlaceholder": "Which agent will use it",
  "agents.token.safety": "Safety",
  "agents.token.create": "Create token",
  "agents.token.creating": "Creating…",
  "agents.token.failed": "The token couldn’t be created. Try again.",
  "agents.token.once": "Copy it now. It won’t be shown again.",
  "agents.token.restartHint": "Some agents load new MCP servers on your next chat or thread.",
  "agents.token.formats": "Format",
  "agents.token.json": "JSON",
  "agents.token.prompt": "Prompt",
  "agents.token.command": "Command",
  "agents.token.raw": "Token",
  "agents.token.url": "Address",
  "agents.token.share": "Share",
  "agents.row.token": "Access token",
  "agents.section.waiting": "Waiting to connect",
  "agents.waiting.asked": "asked {time} ago",
  "agents.waiting.askedNow": "asked just now",
  "remoteAccess.strip.off": "Opensteer can’t be reached from other devices",
  "remoteAccess.strip.offDetail": "Sign in to connect an agent from another computer.",
  /** The web's words for the same strip. */
  "reach.strip.off": "Opensteer can’t be reached from other devices",
  "remoteAccess.strip.signIn": "Sign in",
  "remoteAccess.strip.turningOn": "Connecting…",
  "remoteAccess.strip.healing": "Connecting…",
  "remoteAccess.strip.stalled": "Can’t reach Opensteer right now.",
  "remoteAccess.panel.title": "Reach Opensteer from anywhere",
  "remoteAccess.panel.detail": "So Claude, ChatGPT and others can reach Opensteer.",
  "remoteAccess.unreadable": "Couldn’t check whether other devices can use Opensteer",

  "consent.origin.destination": "Access goes to {origin}. Anyone who runs that service gets it.",
  "consent.origin.localDestination":
    "Access goes to an app on the device that started this sign-in.",
  "consent.scope.title": "What it can use",
  "consent.scope.selected.label": "Choose what it can use",
  "consent.scope.selected.detail": "Only what you pick below.",
  "consent.scope.everything.label": "Everything Opensteer can do",
  "consent.scope.everything.detail": `All devices, apps, plugins, Tasks and shared browsers. ${allBrowsersAccessWarning} For an agent you trust as much as yourself.`,
  "consent.scope.everything.settingsNote": "Changing your settings also needs Full access.",
  "consent.scope.nothingChosen":
    "{agent} can connect, but can’t use anything until you choose something.",
  "consent.browser.title": "Browser",
  "consent.browser.newProfile": "A browser of its own",
  "consent.browser.newProfile.detail": "Starts signed out. Sign in only to what it needs.",
  "consent.browser.existing.summary": "Signed in to the sites you use there",
  "consent.browser.keepOn": "Keep it on",
  "consent.browser.shareWarning":
    "{agent} can use {profile} as you. {warning} A new profile starts signed out.",
  "consent.browser.pickerFooter": `{agent} gets full control of each profile you pick. ${selectedBrowsersAccessWarning} It can’t open your saved passwords or cards. When it needs one, it asks you and Opensteer fills it in. Once filled, the page and the agent can read it. A page it works in can replace what is on the clipboard.`,
  "consent.browser.device.online": "{device} · Online",
  "consent.browser.device.offline": "{device} · Offline",
  "consent.browser.device.unknown": "Not opened on a device yet",
  "consent.plugins.title": "Plugins and data",
  "consent.plugins.off": "Off",
  "consent.plugins.read": "Read",
  "consent.plugins.readWrite": "Read and write",
  "consent.plugins.footer":
    "Read lets it look things up. Read and write can allow an agent to run commands on a hosted app and change live data. Supervised still asks first.",
  "consent.plugins.more": "Only your first plugins are listed here.",
  "consent.tasks.title": "Tasks",
  "consent.tasks.detail":
    "Lets it run tasks on {home}: read and change files and run commands there. The tasks it starts work in your Agent home. In Auto and Full access, they can change files there without asking you, including your agent instructions and skills.",
  "consent.tasks.warning":
    "This is the most powerful choice. Work it starts can change anything on {home} that Opensteer can, inside the safety mode below. Opensteer can stop what happens next, but can’t undo what an agent already did.",
  "consent.safety.title": "Safety mode",
  "consent.name.title": "Name",
  "consent.name.placeholder": "Connection name",
  "consent.finePrint":
    "{agent} can’t approve its own requests, open your saved passwords or cards, or change your settings, except to turn off something you shared with it.",
  "consent.finePrint.everything":
    "{agent} can’t approve its own requests or open your saved passwords or cards, and it asks you before it changes your settings.",
  "consent.finePrint.everythingFull":
    "{agent} can’t approve its own requests or open your saved passwords or cards. With everything at Full access, it and the tasks it starts can change your settings.",
  "consent.allow": "Allow",
  "consent.allowAgain": "Check the details, then press Allow again.",
  "consent.allowing": "Allowing…",
  "consent.deny": "Deny",
  "consent.denying": "Denying…",
  "consent.choose": "Choose",
  "consent.hide": "Hide",
  "consent.loading": "Loading connection request…",
  "consent.missing": "This connection request is missing. Start again from the agent.",
  "consent.code.label": "Code",
  "consent.code.shown":
    "The Opensteer app asks for this code when you approve. Only enter it on your own devices.",
  "consent.code.prompt": "Enter the code shown where you started connecting {agent}.",
  "consent.code.placeholder": "6-digit code",
  "consent.code.warning":
    "Only enter a code shown on a page you opened yourself. Opensteer never asks for it any other way.",
  "consent.code.mismatch":
    "That code doesn’t match. Check the page where you started and try again.",
  "consent.code.ended": "Too many wrong codes. Start connecting again from the agent.",
  "consent.waiting": "Waiting for you to approve in Opensteer…",
  "consent.finishing": "Approved. Finishing the connection…",
  "consent.finishIn": "Finish in {agent}",
  "consent.answeredElsewhere": "Done. {agent} finishes connecting where it started.",
  "consent.browser.may":
    "Starts signed out. {agent} might work there without asking, sending and buying included.",
  "consent.browser.own":
    "Starts signed out. {agent} can work there without asking, sending and buying included.",
  "consent.expected": "You started connecting {agent} a moment ago.",
  "consent.sameAgentWaiting":
    "{count} sign-ins for {agent} are waiting. Enter the code shown where you started.",
  "consent.deniedElsewhere": "Denied. {agent} isn’t connected.",
  "consent.launch.finishing": "Answered in Opensteer. Returning to the agent…",
  "consent.launch.ended.title": "This sign-in ended",
  "consent.launch.ended.detail":
    "It expired, or too many wrong codes were entered. Start connecting again from the agent.",
  "agents.row.tokenReuse": "Disconnected: its sign-in was used from two places",
  "consent.allowed.title": "Connected agent added",
  "consent.allowed.detail": "Go back to the agent to continue.",
  "consent.error.verificationChanged": agentConnectionVerificationChangedMessage,
  "consent.error.approve": "The connection couldn’t be approved. Try again.",
  "consent.error.deny": "The request couldn’t be denied. Try again.",
  "consent.error.approveUnknown": "Couldn’t confirm the connection was approved.",
  "consent.error.denyUnknown": "Couldn’t confirm the request was denied.",
  "consent.error.newProfile": "The new profile couldn’t be created. Try again.",
  "consent.edge.expired.title": "This request expired",
  "consent.edge.expired.detailUnnamed": "Start connecting again from the agent.",
  "consent.edge.answered.title": "Already answered",
  "consent.edge.answered.detail": "This request is closed.",
  "consent.edge.failed.title": "Can’t review this request",
  "consent.edge.failed.detail": "Check your connection and try again.",
  "consent.edge.noDeviceOnline":
    "None of your devices are online. {agent} can use its profile once {device} is back.",
  "consent.edge.noApps.title": "No apps approved yet",
  "consent.edge.noApps.detail": "Approve an app on a device, then add it here.",
  "consent.edge.noPlugins": "No plugins installed.",
  "consent.edge.openDevices": "Open Devices",
  "consent.launch.title": "Review the agent in Opensteer",
  "consent.launch.lead":
    "An agent wants to connect. Open the Opensteer app on this {device} to choose what it can do. Nothing is allowed until you say so.",
  "consent.launch.signInLead":
    "An agent wants to connect. Open the Opensteer app on this {device}, or sign in here, to choose what it can do. Nothing is allowed until you say so.",
  "consent.launch.open": "Open Opensteer",
  "consent.launch.signIn": "Sign in here",
  "consent.launch.qr": "Or scan with your phone to review it there.",
  "consent.launch.qrLabel": "Code that opens this request in Opensteer on your phone",
  "consent.launch.invalid": "This connection request is invalid. Start again from the agent.",
  "common.close": "Close",
  "common.loading": "Loading…",
  "common.tryAgain": "Try again",
  "agent.readFailed": "Couldn’t read your connected agents.",
  "messaging.chats.loading": "Reading this account’s chats…",
  "messaging.chats.readFailed": "Couldn’t read this account’s chats.",
  "common.cancel": "Cancel",

  "agent.status.working": "Working now",
  "agent.status.stoppingDetail":
    "It can’t start anything new. What it already began is still ending.",
  "agent.status.awaitingStop":
    "It can’t start anything new. Opensteer hasn’t heard yet that everything it began has ended.",
  "agent.status.stoppedUntilResume": "Stopped until you press Resume.",
  "agent.status.stopped": "Stopped",
  "agent.status.stoppedDetail": "You stopped it. It can’t do anything until you resume it.",
  "agent.status.idle": "Not doing anything",
  "agent.status.idleDetail": "Last used {time}.",
  "agent.status.unused": "Not used yet.",
  "agent.status.paused": "Paused",
  "agent.status.unknown": "Not known to this app",
  "agent.status.unknownDetail":
    "Opensteer reports something this app doesn’t know yet. Update this app to see whether it can still act.",
  "chat.paused.you": "You paused its messaging account.",
  "chat.paused.unknown": "This chat is paused.",
  "chat.paused.attention": "Paused because {account} needs attention.",
  "chat.paused.replies": "Its replies are held to be sent in order when it’s back.",
  "chat.paused.kept":
    "Messages sent while this is paused arrive when it’s back; one sent more than an hour before is answered that it came too late.",
  "chat.paused.lost": "Messages sent while this is paused are not delivered.",
  "chat.paused.resume": "Resume its account in Messaging to go on.",
  "chat.paused.attentionDetail":
    "It says: {detail} Fix that on its messaging account, then check it again.",
  "chat.paused.attentionFix": "Open its messaging account and check it again.",
  "chat.where.title": "Where",
  "chat.where.dm": "Direct messages to {account} on {provider}",
  "chat.where.channel": "{conversation} on {provider}, through {account}",
  "chat.speakers.title": "Who can give it work",
  "chat.speakers.me": "You, as {identity}",
  "chat.speakers.meDetail":
    "Only messages you send as {identity} give this agent work. To use another account, add it on Messaging: the new one replaces this one.",
  "chat.speakers.meNone": "You, once you add your account",
  "chat.speakers.meNoneDetail":
    "Opensteer doesn’t know which {provider} account is yours yet. Add yours on Messaging; until then, nothing sent here gives this agent work.",
  "chat.speakers.anyone": "Anyone who can write in {conversation}",
  "chat.speakers.anyoneDetail":
    "Anyone who can write there can give this agent work. Their tasks run without your personal context, in a folder of their own instead of your Agent home. That folder is not a wall: a task can still reach other files on that computer, as far as its safety mode allows.",
  "chat.speakers.fixed":
    "This is chosen when the chat is added and can’t be changed. To change it, disconnect this chat and add it again.",
  "chat.ended.you": "You disconnected it.",
  "chat.ended.unknown": "This chat has ended.",
  "chat.ended.account": "Its messaging account was disconnected.",
  "chat.ended.computer": "The Mac it used was removed, or can no longer use Messages.",
  "chat.ended.again": "To use it again, add the chat again on Messaging.",
  "chat.unknownReply":
    "1 reply may have been sent. Opensteer couldn’t confirm it arrived, so it won’t send it again.",
  "chat.unknownReplies":
    "{count} replies may have been sent. Opensteer couldn’t confirm they arrived, so it won’t send them again.",
  "chat.tasks.title": "Recent work",
  "chat.tasks.empty": "Nothing yet.",
  "chat.tasks.running": "Running",
  "chat.tasks.done": "Not running",
  "chat.tasks.stop": "Stop",
  "chat.tasks.stopping": "Stopping…",
  "chat.tasks.open": "Open",
  "chat.row": "{where} · {summary}",
  "chat.grant.tasks": "Always on: a chat can only start tasks.",
  "chat.grant.refused": "This chat can’t use that",
  "messaging.title": "Messaging",
  "messaging.lead":
    "Message Opensteer from Slack or iMessage. Each chat is a connected agent: you choose what it can use, and you can stop or disconnect it like any other.",
  "messaging.add": "Add an account",
  "messaging.empty": "No messaging account yet. Add one to message Opensteer.",
  "messaging.loading": "Loading your messaging accounts…",
  "messaging.readFailed": "Couldn’t read your messaging accounts.",
  "messaging.status.connected": "Connected",
  "messaging.status.pending": "Connecting",
  "messaging.status.paused": "Paused",
  "messaging.status.needs-attention": "Needs attention",
  "messaging.status.revoked": "Removed",
  "messaging.status.unknown": "Not known to this app",
  "messaging.status.stale": "Not read just now",
  "messaging.pause": "Pause",
  "messaging.resume": "Resume",
  "messaging.check": "Try again",
  "messaging.fix": "Fix setup",
  "messaging.remove": "Remove account",
  "messaging.remove.title": "Remove {account}?",
  "messaging.remove.body":
    "Every chat on it ends, and nothing sent there starts tasks again. Replies that may already have been sent can’t be taken back.",
  "messaging.pausedNoteUnknown": "Paused: its chats hold their replies until you resume it.",
  "messaging.pausedNote": "Paused: its chats hold their replies until you resume it. {sent}",
  "messaging.me.title": "You on {provider}",
  "messaging.me.linked": "{identity} is you. Messages from it count as you in your chats.",
  "messaging.me.none": "Opensteer doesn’t know which {provider} account is yours yet.",
  "messaging.me.link": "Add my account",
  "messaging.me.relink": "Use another account",
  "messaging.me.code":
    "Send {code} to {account} in a direct message from your own {provider} account. It works once, until {time}. Nothing is said in the chat; this page shows your account once it’s confirmed.",
  "messaging.me.replaces": "Using another account replaces {identity} as you.",
  "messaging.computer.none":
    "Messages isn’t on any of your Macs yet. Install it from the catalog first.",
  "messaging.computer.off": "Messages is off on {mac}. Allow it there first.",
  "messaging.computer.read-only":
    "Messages has read-only tools on {mac}, so it can’t send. Choose all tools there first.",
  "messaging.computer.permissions": "Messages is off in macOS on {mac}. Turn it on there first.",
  "messaging.computer.offline": "{mac} is offline. Open Opensteer on it first.",
  "messaging.computer.starting": "{mac} is still starting. This page goes on when it’s ready.",
  "messaging.computer.catalog": "Browse the catalog",
  "messaging.computer.plugin": "Open Messages",
  "messaging.me.whenFixed":
    "Until this account is fixed, the code can’t confirm your account: fix its setup first, then send it.",
  "messaging.me.whenResumed":
    "Once this account is resumed, sending the code confirms your account.",
  "messaging.chats.title": "Chats",
  "messaging.chats.empty": "No chat on this account yet.",
  "messaging.chats.add": "Add a chat",
  "messaging.chat.where": "Where",
  "messaging.chat.dm": "Direct messages",
  "messaging.chat.channel": "One channel",
  "messaging.chat.channelId": "Channel ID",
  "messaging.chat.channelIdHint": "From the channel’s details in {provider}, such as C0123ABCD.",
  "messaging.chat.channelName": "Channel name",
  "messaging.chat.speakers": "Who can give it work",
  "messaging.chat.me": "Only me",
  "messaging.chat.meDetail": "Messages you send from your own account.",
  "messaging.chat.anyone": "Anyone in the channel",
  "messaging.chat.anyoneDetail":
    "Anyone who can write there can give this agent work. Their tasks run without your personal context, in a folder of their own instead of your Agent home. That folder is not a wall: a task can still reach other files on that computer, as far as its safety mode allows.",
  "messaging.chat.fixed":
    "This can’t be changed later; to change it, disconnect the chat and add it again.",
  "messaging.chat.grant": "It starts with Tasks only. Choose what else it can use on its page.",
  "messaging.chat.create": "Add chat",
  "messaging.chat.creating": "Adding…",
  "messaging.chat.cancel": "Cancel",
  "messaging.phone.computer": "Add {provider} from Opensteer on the Mac it will use.",
  "messaging.phone":
    "Add a chat from Opensteer on your computer: there you choose where it listens and who can give it work. Here you can see each chat, pause or resume its account, stop its work and disconnect it.",
  "agent.watch": "Watch",
  "agent.canUse.selected": "Chosen by you",
  "agent.canUse.everything": "Everything Opensteer can do",
  "agent.narrow.title": "Limit {agent} to what you choose?",
  "agent.narrow.body": "It stops being able to use anything you don’t pick.",
  "agent.narrow.confirm": "Limit",
  "agent.conflict": "This changed on another device. Showing what’s set now.",
  "agent.tooLarge": "This selection is too large. Choose fewer items.",
  "agent.profileKept":
    "The browser profile was made, but this agent didn’t get it. Turn it on below to try again.",
  "agent.activity.title": "Recent activity",
  "agent.activity.unavailable":
    "This Opensteer doesn’t keep a list of what connected agents did yet.",
  "agent.activity.empty": "It hasn’t used any of your browsers, devices or plugins yet.",
  "agent.about.title": "About",
  "agent.about.name": "Name",
  "agent.about.says": "Calls itself",
  "agent.about.origin": "Address it uses",
  "agent.about.originUnknown": "Not proven",
  "agent.about.signsIn": "Signs in with",
  "agent.about.connected": "Added",
  "agent.about.expires": "Ends if unused",
  "agent.notFound": "This agent isn’t connected anymore.",
  "agent.back": "Connected agents",
  "agent.disconnect": "Disconnect {agent}",
  "agent.disconnecting": "Disconnecting…",
  "agent.disconnect.title": "Disconnect {agent}?",
  "agent.disconnect.body":
    "It stops right away and can’t use anything again unless you connect it again. Tabs it was using stay open so you can check them.",
  "agent.disconnect.confirm": "Disconnect",

  "disconnect.revoked.label": "{agent} can’t do anything now",
  "disconnect.revoked.detail": "Its access ended at {time}.",
  "disconnect.step.removed": "Access removed",
  "disconnect.step.stopping": "Stopping its work",
  "disconnect.step.stopped": "Stopped",
  "disconnect.stopping.label": "Stopping its work",
  "disconnect.stopping.detailGeneric":
    "Confirming with your devices that its work stopped. {agent} already can’t use anything.",
  "disconnect.stopped.label": "Disconnected",
  "disconnect.stopped.detailRevokedAt":
    "Its access ended at {time}, and everything it was doing has stopped.",
  "disconnect.stopped.remove": "Remove from list",
  "disconnect.stopped.removing": "Removing…",
  "disconnect.expired.label": "Expired",
  "disconnect.expired.detail": "Its access ended {time}. Connect it again from {agent} to use it.",
  "disconnect.uncertain.label": "Check its last action",
  "disconnect.uncertain.detailGeneric":
    "Contact was lost while {agent} was in the middle of something. It may have finished. Check what it was working on before you rely on it.",
  "disconnect.uncertain.detail.stopped":
    "You stopped {agent} while it was in the middle of something. Part of it may have happened. Check what it was working on before you rely on it.",
  "disconnect.uncertain.detail.disconnected":
    "You disconnected {agent} while it was in the middle of something. Part of it may have happened. Check what it was working on before you rely on it.",
  "disconnect.uncertain.detail.expired":
    "Access for {agent} expired while it was in the middle of something. Part of it may have happened. Check what it was working on before you rely on it.",
  "disconnect.uncertain.detail.narrowed":
    "You changed what {agent} can use while it was in the middle of something. Part of it may have happened. Check what it was working on before you rely on it.",
  "disconnect.uncertain.detail.tab-closed":
    "You closed the tab {agent} was using while it was in the middle of something. Part of it may have happened. Check what it was working on before you rely on it.",
  "disconnect.uncertain.detail.profile-deleted":
    "You deleted the browser profile {agent} was using. Part of its work may have happened. Check before you rely on it.",
  "disconnect.uncertain.device": "It was on {device}.",
  "grant.device": "Everything on {device}",
  "grant.deviceApps": "All allowed apps on {device}",
  "grant.guestBrowser": "Guest browser on {device}",
  "grant.removedDevice": "a removed device",
  "grant.someDevice": "a device",
  "grant.device.stillNeeds": "The device’s switches and the apps approved there still apply.",
  "grant.refused.deviceUnavailable": "A device in this choice is no longer one of your devices.",
  "grant.removed.action": "Take off",
  "grant.devices.title": "Devices",
  "grant.devices.caption": "Choose what it can use on each one. Open a device to see what’s on it.",
  "grant.unplaced.title": "Not on a device yet",
  "grant.unplaced.caption": "Profiles and plugins that aren’t on one of your devices now.",
  "grant.profiles.title": "Browser profiles",
  "grant.apps.title": "Apps",
  "grant.apps.none": "No apps are approved for agents on this computer yet.",
  "grant.apps.search": "Search {count} apps",
  "grant.apps.showAll": "Show all {count} apps",
  "grant.apps.noMatch": "No app matches “{query}”.",
  "grant.screens.title": "Screen",
  "grant.data.title": "Data on this device",
  "grant.data.caption":
    "It reads these directly, and changes them where you allow, without opening the app.",
  "grant.accounts.title": "Accounts",
  "grant.accounts.caption":
    "Services you’ve connected. It works with them directly, without opening an app or a browser.",
  "grant.accounts.none": "No plugins installed.",
  "grant.level.label": "Access for {thing}",
  "grant.tasks.title": "Tasks",
} as const;

export type ConnectedAgentsCopyId = keyof typeof connectedAgentsCopy;

type ForbiddenOutsideAgentCopyKey = "agent" | "label" | "name" | "task";
const forbiddenOutsideAgentCopyKeys = new Set<string>(["agent", "label", "name", "task"]);

export type SafeAgentCopyValues = Readonly<Record<string, string | number>> &
  Partial<Record<ForbiddenOutsideAgentCopyKey, never>>;

function formatAgentCopy(
  id: ConnectedAgentsCopyId,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return connectedAgentsCopy[id].replace(/\{(\w+)\}/gu, (whole, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : whole,
  );
}

/**
 * One string from `connectedAgentsCopy` for Opensteer's own words and numbers. Outside-name keys
 * (`agent`, `label`, `name`, `task`) are forbidden here: use `agentSentence` or `agentText`.
 */
export function agentWords(id: ConnectedAgentsCopyId, values: SafeAgentCopyValues = {}): string {
  for (const key of Object.keys(values)) {
    if (forbiddenOutsideAgentCopyKeys.has(key)) {
      throw new TypeError(
        `agentWords("${id}") forbids outside-name key "${key}"; use agentSentence instead.`,
      );
    }
  }
  return formatAgentCopy(id, values);
}

/**
 * A copy sentence with values from outside Opensteer in it as parts: each name someone else gave
 * (an agent's, an account's, a conversation's) a `{ name }`, drawn as a name and never as
 * Opensteer's words (`SentenceText`, `phoneSentence`). A value that is Opensteer's own words
 * ("This connected agent") is a plain string, as in any `SentencePart`. `values` are Opensteer's
 * own too (a count, a device's name the person gave on this Home, a provider's label).
 */
export function agentSentence(
  id: ConnectedAgentsCopyId,
  outside: Readonly<Record<string, SentencePart>>,
  values: Readonly<Record<string, string | number>> = {},
): readonly SentencePart[] {
  const words: Record<string, string | number> = { ...values };
  const parts: Record<string, { readonly name: string } | { readonly address: string }> = {};
  for (const [key, part] of Object.entries(outside))
    if (typeof part === "string") words[key] = part;
    else parts[key] = part;
  return sentenceWith(
    (slot) =>
      formatAgentCopy(id, {
        ...words,
        ...Object.fromEntries(Object.keys(parts).map((key) => [key, slot(key)])),
      }),
    parts,
  );
}

/**
 * The consent's fine print for what is chosen: with everything at Full access a connected agent
 * and the tasks it starts can change the person's settings (the door answers it at once, and its
 * tasks are offered the settings tools); with everything below Full access it asks first; under a
 * selected grant it reaches no setting but turning off something it holds.
 */
export function consentFinePrintId(
  scope: "everything" | "selected",
  mode: ThreadAccessMode,
): ConnectedAgentsCopyId {
  if (scope === "selected") return "consent.finePrint";
  return mode === "full-access"
    ? "consent.finePrint.everythingFull"
    : "consent.finePrint.everything";
}

/** The same as plain text, for a title, an alert or a label: each name cleaned and quoted. */
export function agentText(
  id: ConnectedAgentsCopyId,
  outside: Readonly<Record<string, SentencePart>>,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return plainSentence(agentSentence(id, outside, values));
}

/**
 * How the safety mode reads where a connection's mode is chosen: for a connected agent, and for
 * a chat that answers only you, whose tasks work in your Agent home. A connected agent is offered
 * only the modes it may hold (`connectionAccessModeOptions`); Auto-accept edits stays described
 * for a task it started on that mode before, whose picker reads these words. Task composers keep
 * `accessModeOptions`. A safety check is the engine's own, never Opensteer's.
 */
export const connectionModeDescriptions: Readonly<Record<ThreadAccessMode, string>> = {
  "approval-required": "Asks you before anything that changes something.",
  "auto-accept-edits":
    "Its tasks edit files in their own folder without asking, and the engine asks before what it counts as riskier. Its own direct actions ask you before anything that changes something.",
  auto: "Its tasks run under the engine’s own safety check. Its own direct actions ask you before anything that changes something.",
  "full-access":
    "Never asks. It can change anything in your Agent home, and anything else on that computer that your user account can.",
};

/** A chat has no direct actions: what Auto-accept edits means for the tasks it starts. */
const chatAutoAcceptEdits =
  "Edits files in the task’s own folder without asking; the engine asks you before what it counts as riskier.";

/** The same, for a chat that answers only you: its tasks work in your Agent home. */
export const ownerChatModeDescriptions: Readonly<Record<ThreadAccessMode, string>> = {
  "approval-required": connectionModeDescriptions["approval-required"],
  "auto-accept-edits": chatAutoAcceptEdits,
  auto: "Acts without asking whenever the engine’s own safety check allows it, and can change files in your Agent home.",
  "full-access": connectionModeDescriptions["full-access"],
};

/** What a safety mode means for one connection: Opensteer's words, or a sentence with a name. */
export type ConnectionModeDescription = string | readonly SentencePart[];

/**
 * The same, for a chat that anyone in a conversation can give work: what each mode lets the
 * people there have its tasks do. The conversation's name is someone else's, so it is a name
 * part (`SentenceText`, `phoneSentence`), never words of Opensteer's.
 */
export function anyoneChatModeDescriptions(
  conversation: string,
): Readonly<Record<ThreadAccessMode, ConnectionModeDescription>> {
  const name = { name: conversation };
  return {
    "approval-required": connectionModeDescriptions["approval-required"],
    "auto-accept-edits": chatAutoAcceptEdits,
    auto: [
      "People in ",
      name,
      " can have it act without asking you whenever the engine’s own safety check allows it. That can reach files outside its folder.",
    ],
    "full-access": [
      "Never asks. People in ",
      name,
      " can have it do anything on its computer that your user account can.",
    ],
  };
}

/**
 * What a task says when the chat or connected agent that started it has ended: the Home's own
 * refusal (`chatEndedMessage` / `agentEndedForPersonMessage` in `@opensteer/core`).
 */
export function taskOriginEndedMessage(origin: "chat" | "agent"): string {
  return origin === "chat" ? chatEndedMessage : agentEndedForPersonMessage;
}
