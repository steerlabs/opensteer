import type { z } from "zod";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  isPlaceContentPart,
  messageContentMaxSerializedBytes,
  messageTextPartMaxLength,
  noBrowserSessionId,
  ThreadIdSchema,
  type ThreadId,
} from "@opensteer/core";
import {
  ContentPartSchema,
  type PlaceContentPart,
  type ContentPart,
  type BrowserPageContentPart,
} from "@opensteer/core";
import type { HostApiCommand, HostApiCommandInput } from "@opensteer/protocol";
import type { HostSnapshot } from "./client.js";

export type PendingSendCommand = Extract<
  HostApiCommandInput,
  { readonly type: "thread.sendMessage" }
>;
export type PendingStartCommand = Extract<HostApiCommandInput, { readonly type: "thread.start" }>;
/** What a device keeps until the Home has it: a message, or a new task with its first one. */
export type OutboxCommand = PendingSendCommand | PendingStartCommand;
/** The same, as the contract parsed it: frozen, and what every replay sends. */
export type StoredCommand = Extract<
  HostApiCommand,
  { readonly type: "thread.sendMessage" | "thread.start" }
>;

/** A paste can fit its text part but exceed the byte limit once encoded with the other parts. */
export function messageTooLong(content: readonly z.input<typeof ContentPartSchema>[]): boolean {
  return (
    content.some((part) => part.type === "text" && part.text.length > messageTextPartMaxLength) ||
    new TextEncoder().encode(JSON.stringify(content)).byteLength > messageContentMaxSerializedBytes
  );
}

/**
 * A new task names its computer only where that is another one than the main computer: it may reach
 * the Home after a switch, and then starts on whichever is the main one. Its AI account still says
 * where it was written for.
 */
export function forTheMainComputer(
  command: PendingStartCommand,
  environments: HostSnapshot["environments"],
): PendingStartCommand {
  const { environmentId, ...unnamed } = command;
  return command.execution && environments.find(({ id }) => id === environmentId)?.kind === "main"
    ? unnamed
    : command;
}

export function isOutboxCommand(command: HostApiCommand): command is StoredCommand {
  return command.type === "thread.sendMessage" || command.type === "thread.start";
}

/**
 * Messages to one task go in order, the one that starts it first. A new task whose id only its
 * Home will pick (one without `task-id-v1`) is a line of its own.
 */
export function outboxLane(command: OutboxCommand): string {
  return command.threadId ?? `start:${command.idempotencyKey}`;
}

/** The id of the task that a start under this key makes: the same each time the start is sent. */
export function startedTaskId(key: string): ThreadId {
  const uuid = bytesToHex(sha256(utf8ToBytes(key))).replace(
    /^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/u,
    "$1-$2-8$3-8$4-$5",
  );
  return ThreadIdSchema.parse(`thr_${uuid}`);
}

/** The longest page address a message keeps whole; a longer one keeps only its site. */
const browserPageAddressLimit = 2048;

/**
 * The page a person includes with a message, as the content part it is sent
 * as: its tab, the session it was seen in where it has one, and the title and
 * address it showed. It is frozen when the message is kept, so a retry sends
 * the same page even after the person has moved on to another one.
 */
export function browserPagePart(page: {
  readonly sessionId?: string | undefined;
  readonly tabId: string;
  readonly title: string;
  readonly url: string;
  readonly auto?: boolean | undefined;
  readonly documentId?: string | undefined;
}): BrowserPageContentPart {
  const part = ContentPartSchema.parse({
    ...(page.auto === undefined ? {} : { auto: page.auto }),
    ...(page.documentId === undefined ? {} : { documentId: page.documentId }),
    sessionId: page.sessionId ?? noBrowserSessionId,
    tabId: page.tabId,
    title: page.title.slice(0, 256),
    type: "browser-page",
    url: boundedPageAddress(page.url),
  });
  if (part.type !== "browser-page") throw new Error("A browser page part was not made.");
  return part;
}

/** A cut address would name a different page, so an over-long one keeps its site only. */
function boundedPageAddress(address: string): string {
  if (address.length <= browserPageAddressLimit) return address;
  try {
    const url = new URL(address);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : url.protocol;
  } catch {
    return "";
  }
}

export interface PendingSendScope {
  readonly deploymentId: string;
  readonly userId: string;
  readonly threadId: string;
}

/** Recover a draft without choosing or replacing any of its included places. */
export function messageDraftParts(content: readonly z.input<typeof ContentPartSchema>[]): {
  readonly body: string;
  readonly attachments: readonly Extract<ContentPart, { readonly type: "artifact" }>[];
  readonly places: readonly PlaceContentPart[];
} {
  const parsed = content.map((part) => ContentPartSchema.parse(part));
  return {
    body: parsed.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    attachments: parsed.filter((part) => part.type === "artifact"),
    places: parsed.filter(isPlaceContentPart),
  };
}
