import { plainSentence, sentenceWith, type SentencePart } from "./sentence-parts.js";

/**
 * Every word the person reads about a connected agent's own work: its task, its operations,
 * the tab it uses, the Request it opens, and who it is. Web and phone both read these.
 * `{name}` marks a value filled in by `workSentence` (for outside names) or `workWords`
 * (for Opensteer's own words and numbers).
 */
export const agentWorkCopy = {
  "work.someAgent": "A connected agent",
  "work.startedBy": "started by {agent}",
  "work.stopped": "Stopped by you",
  "work.youStopped": "You stopped {agent}.",
  "work.youStoppedOne": "You stopped {agent} and its work in one task.",
  "work.youStoppedMany": "You stopped {agent} and its work in {count} tasks.",
  "work.staysStopped": "It stays stopped until you resume it.",
  "work.automationsStayStopped": "It and its automations stay stopped until you resume it.",
  "work.tabsStay": "Its tabs stay open.",
  "work.ended.revoked": "Ended: {agent} was disconnected",
  "work.ended.expired": "Ended: {agent}’s access expired",
  "work.stop": "Stop {agent}",
  "work.watch": "Follow {agent} across tabs and apps",
  "work.watchPhone": "Show the phone {agent} is using",
  "work.worked": "Worked {time}",
  "work.resume": "Resume {agent}",
  "work.stopDetail": "Stops {agent}.",
  "work.stopOne": "Stops {agent} and its work in one task.",
  "work.stopMany": "Stops {agent} and its work in {count} tasks.",
  "work.resumeDetail":
    "Lets {agent} and its automations work again. A task it started goes on when somebody writes in it.",
  "work.noComposer": "{agent} works from its own app. You can’t write to it here.",
  "work.activityEmpty": "It hasn’t used any of your browsers, devices or plugins yet.",
  "work.activityLoading": "Loading steps…",
  "work.earlierActivity": "Earlier activity",

  "op.tab_list": "Listed tabs in {target}",
  "op.tab_open": "Opened a tab in {target}",
  "op.tab_close": "Closed a tab in {target}",
  "op.browser_use": "Ran a script on {target}",
  "op.computer_use": "Used {target}",
  "op.computer_read": "Looked at {target}",
  "op.plugin_call": "Used {target}",
  "op.browser_connect": "Took direct control of {target}",
  "op.browser_sign_ins": "Asked to copy sign-ins from {target}",
  "op.browser_sign_ins_copy": "Copied sign-ins from {target}",
  "op.browser_sign_ins_change": "Changed sign-ins in {target}",
  "op.other": "Acted on {target}",
  "op.base.tab_list": "List tabs in {target}",
  "op.base.tab_open": "Open a tab in {target}",
  "op.base.tab_close": "Close a tab in {target}",
  "op.base.browser_use": "Run a script on {target}",
  "op.base.computer_use": "Use {target}",
  "op.base.computer_read": "Look at {target}",
  "op.base.plugin_call": "Use {target}",
  "op.base.browser_connect": "Take direct control of {target}",
  "op.base.browser_sign_ins": "Copy sign-ins from {target}",
  "op.base.browser_sign_ins_copy": "Copy sign-ins from {target}",
  "op.base.browser_sign_ins_change": "Change sign-ins in {target}",
  "op.base.other": "Act on {target}",
  "op.now.tab_list": "Listing tabs in {target}",
  "op.now.tab_open": "Opening a tab in {target}",
  "op.now.tab_close": "Closing a tab in {target}",
  "op.now.browser_use": "Running a script on {target}",
  "op.now.computer_use": "Using {target}",
  "op.now.computer_read": "Looking at {target}",
  "op.now.plugin_call": "Using {target}",
  "op.now.browser_connect": "Controlling {target}",
  "op.now.browser_sign_ins": "Asking to copy sign-ins from {target}",
  "op.now.browser_sign_ins_copy": "Copying sign-ins from {target}",
  "op.now.browser_sign_ins_change": "Changing sign-ins in {target}",
  "op.now.other": "Working in {target}",
  "op.failed.tab_list": "Couldn’t list tabs in {target}",
  "op.failed.tab_open": "Couldn’t open a tab in {target}",
  "op.failed.tab_close": "Couldn’t close a tab in {target}",
  "op.failed.browser_use": "Couldn’t run a script on {target}",
  "op.failed.computer_use": "Couldn’t use {target}",
  "op.failed.computer_read": "Couldn’t look at {target}",
  "op.failed.plugin_call": "Couldn’t use {target}",
  "op.failed.browser_connect": "Couldn’t take control of {target}",
  "op.failed.browser_sign_ins": "Couldn’t copy sign-ins from {target}",
  "op.failed.browser_sign_ins_copy": "Couldn’t copy sign-ins from {target}",
  "op.failed.browser_sign_ins_change": "Couldn’t change sign-ins in {target}",
  "op.failed.other": "Couldn’t act on {target}",
  "op.onDevice": "{action} on {device}",
  "trace.callsUnavailable": "Couldn’t load calls.",
  "roster.token": "Token",
  "roster.added": "Added {date}",
  "op.by.structural-read": "Reading only",
  "op.by.ownBrowser": "Its own browser",
  "op.by.full-access": "Full access",
  "op.by.reviewer": "Allowed by Auto",
  "op.by.person": "Allowed by you",
  "op.refused.person": "You didn’t allow it",
  "op.refused.other": "Not allowed: {message}",
  "op.outcome.completed": "Done",
  "op.outcome.failed": "Failed",
  "op.outcome.refused": "Not allowed",
  "op.outcome.unknown": "Uncertain",
  "op.outcome.notSent": "Not sent",
  "op.ending.stopped": "Stopped",
  "op.ending.disconnected": "Disconnected",
  "op.ending.expired": "Access expired",
  "op.ending.narrowed": "Access changed",
  "op.ending.tab-closed": "Tab closed",
  "op.ending.profile-deleted": "Browser profile deleted",
  "op.ending.contact-lost": "Lost contact. It may have happened.",
  "op.unsent.contact-lost": "Lost contact.",
  "op.state.pending": "Waiting for you",
  "op.state.running": "Running…",
  "cmd.asked": "Waiting for you",
  "cmd.approved": "You approved it",
  "cmd.approvedThen": "You approved it · {outcome}",
  "cmd.declined": "You declined it",
  "cmd.withdrawn": "The agent took it back",
  "cmd.closed": "Closed",
  "op.calls": "What it ran",

  "dock.stop": "Stop",
  "dock.resume": "Resume",

  "ask.agentTitle": "Connected agent {agent} asks",
  "ask.agentTitleUnnamed": "Question from a connected agent",
  "ask.share": "Share something with {agent}",
  "ask.title": "{agent}: {question}",
  "ask.says": "{agent} says:",
  "ask.context": "{target} · {device}",
  "ask.calls": "Show exactly what it will run",
  "ask.hideCalls": "Hide what it will run",
  "ask.allow": "Allow once",
  "ask.connect": "Allow for 10 minutes",
  "ask.connected": "You allowed up to 10 minutes of browser control.",
  "ask.sites": "It can use every site you’re signed in to in this browser.",
  "ask.deny": "Don’t allow",
  "ask.after": "{agent} is told your answer. Allowing this once doesn’t give it any more access.",
  "ask.expired": "This request expired. {agent} was told no one answered.",
  "ask.allowed": "You allowed this once.",
  "ask.denied": "You didn’t allow this.",
  "ask.withdrawn": "No longer needed.",
  "ask.openPage": "Open the page",
  "ask.withdrawn.stopped": "No longer needed: you stopped {agent}.",
  "ask.withdrawn.revoked": "No longer needed: {agent} was disconnected.",

  "who.selfAsserted": "says it is",
  "who.saysItIs": "Says it is {name}",
  "who.verifiedAs": "Verified: {name}",
  "who.verified": "Verified",
  "who.local": "an app on a computer",
  "who.consentWarning": "Only allow this if you started it yourself.",
  "who.withdrawn": "No longer verified since {date}.",
  "who.withdrawnDetail": "Check its last action or disconnect it.",
  "who.disconnect": "Disconnect",
  "who.consentHeading": "An agent wants to connect",
  "who.claim": "It calls itself: {name}",
  "who.namedOrigin": "{role}: {name} · {origin}",
  "who.redirectOrigin": "{role}: {origin}",
  "who.thisAgent": "This connected agent",
  "who.appAt": "An app at {host}",
  "who.localApp": "An app on a computer",
  "who.unnamed": "an app with no name",
  "who.origin.verified": "Holds the access",
  "who.origin.redirect": "Returns to",
  "who.yourName": "Your name for it",
} as const;

export type AgentWorkCopyId = keyof typeof agentWorkCopy;

type ForbiddenOutsideCopyKey = "agent" | "label" | "name" | "task";
const forbiddenOutsideCopyKeys = new Set<string>(["agent", "label", "name", "task"]);

export type SafeWorkCopyValues = Readonly<Record<string, string | number>> &
  Partial<Record<ForbiddenOutsideCopyKey, never>>;

function formatWorkCopy(
  id: AgentWorkCopyId,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return agentWorkCopy[id].replace(/\{(\w+)\}/gu, (whole, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : whole,
  );
}

/**
 * One string from `agentWorkCopy` for Opensteer's own words and numbers. Outside-name keys
 * (`agent`, `label`, `name`, `task`) are forbidden here: build those as parts with `workSentence`
 * so every surface quotes and isolates them (`SentenceText`, `phoneSentence`, `isolatedPlainSentence`).
 */
export function workWords(id: AgentWorkCopyId, values: SafeWorkCopyValues = {}): string {
  for (const key of Object.keys(values)) {
    if (forbiddenOutsideCopyKeys.has(key)) {
      throw new TypeError(
        `workWords("${id}") forbids outside-name key "${key}"; use workSentence instead.`,
      );
    }
  }
  return formatWorkCopy(id, values);
}

/**
 * A work-copy sentence with outside names as `SentencePart` slots (`{ name }` / `{ address }`)
 * so web (`SentenceText`), mobile (`phoneSentence`), and plain-text surfaces quote and isolate
 * outside names from Opensteer's own words.
 */
export function workSentence(
  id: AgentWorkCopyId,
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
      formatWorkCopy(id, {
        ...words,
        ...Object.fromEntries(Object.keys(parts).map((key) => [key, slot(key)])),
      }),
    parts,
  );
}

/** The same as plain text: each name cleaned and quoted. */
export function workText(
  id: AgentWorkCopyId,
  outside: Readonly<Record<string, SentencePart>>,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return plainSentence(workSentence(id, outside, values));
}
