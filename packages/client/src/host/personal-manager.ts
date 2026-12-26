import type { HostSnapshot } from "./client.js";
import type { StoredMessage } from "./message-outbox.js";
import type { PendingStartCommand } from "./pending-send.js";
import type { TaskList } from "./task-list.js";
import { formatClockTime } from "./thread-list-model.js";

/**
 * A personal manager is a task like any other: a chat (`Thread.chat`) working in Agent home's
 * `manager` folder, whose AGENTS.md says what it is. It sets its own automations. Everything an app
 * needs to offer one is here, and anything else can start one the same way.
 */
export const managerStart = {
  chat: true,
  folder: "manager",
  title: "Personal manager",
} as const satisfies Partial<PendingStartCommand>;

/** Says to an engine, which takes a message to be all it was asked, that this starts a manager. */
const startLine = "You’re my personal manager now.";

export const managerWords = {
  name: managerStart.title,
  /** What starts one, from a list or with nothing written. */
  sayHi: "Say hi",
  intro: "Text it like you’d text a person. It gets on with things and texts you when it matters.",
  model: "It’s best on your strongest model, and uses that AI account through the day.",
  placeholder: "Say hi…",
  /** What starting it with nothing written says. */
  hello: `Hey! ${startLine} Get to know me and take it from there.`,
  start: "Send",
  /** In its place in a list, while this device still holds what starts it. */
  sending: "Sending…",
  notSent: "Not sent",
  /** Why the next message to it can't go yet: sent now it would start another. */
  onItsWay: "Your first message is still on its way.",
  typing: "typing",
  /** All it did, its own work with what was said, and the way back to the chat. */
  log: "Work log",
  chat: "Back to chat",
  /** A chat with nothing in it, and one with older history that still may have. */
  silent: "Nothing said yet",
  silentLately: "Nothing said lately",
  /** Its switch in Settings, for someone who has none. */
  suggest: "Suggest a personal manager",
  suggestDetail: "Shows “Say hi” above your tasks. Nothing runs until you do.",
  /** Under the name of each one they have (`chatStanding`), and what ends it (`taskDoneQuestion`). */
  working: "Working for you",
  turnOff: "Turn off…",
} as const;

/** What its row says where a list would say when it last spoke. */
export const managerOfferWords = {
  offer: managerWords.sayHi,
  sending: managerWords.sending,
  refused: managerWords.notSent,
} as const;

/**
 * The first message to a manager: what they wrote, or `managerWords.hello` for nothing. Their own
 * words get one line saying what they start (evals/agent-tools, area manager), unless they say “my
 * personal manager” themselves, as an edited hello does and a message taken back to be sent again.
 */
export function managerFirstMessage(written: string): string {
  const words = written.trim();
  if (!words) return managerWords.hello;
  return /my personal manager/iu.test(words) ? words : `${words}\n\n${startLine}`;
}

/**
 * What is written to a manager being set up, once the person has a chat: under what is already
 * `held` for that chat. The hello nobody changed is the app's, for starting one.
 */
export function writtenForChat(held: string, written: string): string {
  return [held, written.trim() === managerWords.hello ? "" : written].filter(Boolean).join("\n\n");
}

/**
 * The part of `thread.start` that makes a manager of what they send, its words made its first
 * message. A device keeps the whole command, so it is sent as it is shown, however often.
 */
export function startsManager(content: PendingStartCommand["content"]) {
  const words = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  return {
    ...managerStart,
    content: [
      { type: "text", text: managerFirstMessage(words) },
      ...content.filter((part) => part.type !== "text"),
    ],
  } as const satisfies Partial<PendingStartCommand>;
}

/** The letter a chat's avatar holds. */
export function contactInitial(name: string): string {
  return ([...name.trim()][0] ?? "").toLocaleUpperCase();
}

/** Who the composer writes to in a chat. Until it has a name of its own it is the person's manager. */
export function chatRecipient(title: string): { readonly lead: string; readonly name: string } {
  return { lead: "Text", name: title === managerStart.title ? "your manager" : title };
}

/** When a chat last said something, as briefly as a list of texts says it. */
export function chatTimeLabel(at: string, now: number): string {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "";
  const day = (value: number) => new Date(value).setHours(0, 0, 0, 0);
  const days = Math.round((day(now) - day(time)) / 86_400_000);
  if (days <= 0) return formatClockTime(at);
  if (days === 1) return "Yesterday";
  return new Intl.DateTimeFormat(
    undefined,
    days < 7 ? { weekday: "short" } : { day: "numeric", month: "short" },
  ).format(time);
}

/** What starts a chat, while this device still holds it: someone they text, once it is sent. */
export function heldChat(messages: readonly StoredMessage[]): StoredMessage | null {
  return (
    messages.find(({ command }) => command.type === "thread.start" && command.chat === true) ?? null
  );
}

/**
 * Whether there is a manager to offer: this Home can have one, and the person texts nobody (any
 * open chat is someone they text). `useManagerOffer` says what a device shows of it.
 */
export function offersManager(
  snapshot: Pick<HostSnapshot, "chatTasksAvailable" | "tasks">,
  list: Pick<TaskList, "chats">,
): boolean {
  return snapshot.chatTasksAvailable === true && snapshot.tasks !== null && list.chats.length === 0;
}
