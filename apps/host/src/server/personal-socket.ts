import { randomUUID } from "node:crypto";
import type { WebSocket } from "@fastify/websocket";
import { OpensteerError } from "@opensteer/core";
import {
  apiVersionHeaders,
  negotiatedHostApiVersion,
  type ServedApiVersions,
} from "@opensteer/deployment-authority";
import { PersonalSyncSocket, type RealtimeHub } from "@opensteer/orchestration";
import {
  personalClientFrameMaxBytes,
  personalSocketBudget,
  ScopedClientMessageSchema,
  socketCompressedPartLength,
  socketPartLength,
  type ScopedClientMessage,
} from "@opensteer/protocol/personal-sync";
import { unsupportedVersionCloseCode, type HostToClientMessage } from "@opensteer/protocol";
import { z } from "zod";
import type { AuthenticatedHostSession } from "../identity/auth.js";
import type { createPersonalReads } from "./personal-reads.js";
import type { PersonalResources } from "./personal-resources.js";
import { installWebSocketLiveness, scheduleWebSocketExpiration } from "./websocket-liveness.js";

const authorityCloseCode = 4003;
/**
 * A native sign-in's access token ran out while its session lives on: the
 * client reconnects with a refreshed one, and a session that did end refuses
 * that reconnect. "Going away", never "Session ended".
 */
const credentialRenewalCloseCode = 1001;
/** How long before the handshake deadline the session is checked again. */
const sessionRecheckLeadMilliseconds = 60_000;
const socketBudget = personalSocketBudget;
/** Messages of one socket under way at once. An app has four, and its Stops. */
const socketSendLimit = 16;
/**
 * What the app's socket offers to compress with (`permessage-deflate`). A task's cut is 20 to 50 KB
 * of JSON, which far from the Home takes two or three round trips where a tenth of it takes one.
 * Snapshots and their changes carry the same records as the reads in `compressedReads`.
 * Each message stands alone. With no context takeover, ws skips small messages and the
 * small window keeps an open socket's share of the Host's memory under 100 KB.
 */
export const personalSocketCompression = {
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  serverMaxWindowBits: 13,
  zlibDeflateOptions: { level: 3, memLevel: 7 },
} as const;
const attachVersion = z.object({
  type: z.literal("client.attach"),
  apiVersion: z.int().positive(),
});

/** The text in pieces of at most `length`, none of which ends in the middle of a character. */
function partsOf(text: string, length: number): string[] {
  const parts: string[] = [];
  for (let from = 0; from < text.length;) {
    let to = Math.min(text.length, from + length);
    if (to < text.length && text.codePointAt(to - 1)! > 0xffff) to--;
    parts.push(text.slice(from, to));
    from = to;
  }
  return parts;
}

export function attachPersonalSocket(options: {
  socket: WebSocket;
  onAttach?: (passive: boolean) => void;
  logFailure: (error: unknown) => void;
  authenticated: AuthenticatedHostSession;
  /** The website sign-in behind a browser's session: the hub holds its tab with it. */
  accountGrantId?: string | undefined;
  realtime: RealtimeHub;
  reads: ReturnType<typeof createPersonalReads>;
  resources: PersonalResources;
  refreshOwner: () => void;
  probeMachines: () => void;
  /** What this person is told on this socket alone as it attaches: current in-memory facts. */
  attachedNotices?: (
    userId: AuthenticatedHostSession["session"]["user"]["id"],
  ) => readonly HostToClientMessage[];
  liveText?: import("../runtime/personal-live-text.js").PersonalLiveText;
  /**
   * Authenticates the upgrade's credential again, or answers null. Use renews a
   * session's idle deadline after this socket opened, so the deadline taken at
   * the handshake is checked before it is enforced.
   */
  reauthenticate?: () => Promise<AuthenticatedHostSession["session"] | null>;
  /** Runs a message sent on this socket, for an app that asked whether it may. */
  dispatchSend?:
    | ((
        message: Extract<ScopedClientMessage, { type: "client.send" }>,
      ) => Promise<{ readonly status: number; readonly body: string }>)
    | null;
  /** The app asked for large messages in parts (`socketPartsParameter`). */
  sendsParts?: boolean;
  /** The app versions this Host serves; its own window unless a test states another. */
  serves?: ServedApiVersions;
}) {
  const {
    socket,
    realtime,
    authenticated: { credentialKind, session, surface },
    reads,
    resources,
  } = options;
  // A native token's deadline is the token's, and the session it names outlives it:
  // only this socket goes, to come back with a fresh token. Any other credential's
  // deadline is its session's.
  const renewsCredential = credentialKind === "native-oauth";
  const endAtDeadline = () => {
    if (!renewsCredential) {
      realtime.closeSession(session.id);
      return;
    }
    if (socket.readyState === socket.OPEN)
      socket.close(credentialRenewalCloseCode, "Sign-in renewal needed");
  };
  const deadline = (current: AuthenticatedHostSession["session"]) =>
    Math.min(Date.parse(current.expiresAt), Date.parse(current.absoluteExpiresAt));
  let expires = deadline(session);
  installWebSocketLiveness(socket);
  let attached = false;
  let sending = 0;
  const send = async (
    data: string,
    guard: () => boolean,
    signal: AbortSignal,
    type?: string,
  ): Promise<boolean> => {
    if (signal.aborted || socket.readyState !== socket.OPEN) return false;
    if (socket.bufferedAmount + Buffer.byteLength(data) > socketBudget) {
      socket.close(4009, "Personal socket is over capacity");
      return false;
    }
    if (Date.now() >= expires) {
      if (renewsCredential) endAtDeadline();
      else socket.close(authorityCloseCode, "Session ended");
      return false;
    }
    if (!guard()) return false;
    return new Promise((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      const compress =
        (type === "host.snapshot" || type === "host.changes") &&
        socket.extensions.includes("permessage-deflate");
      const parts = options.sendsParts
        ? partsOf(data, compress ? socketCompressedPartLength : socketPartLength)
        : [data];
      // All in one go, so that no other message comes between them.
      if (parts.length > 1) {
        socket.send(JSON.stringify({ type: "host.parts", count: parts.length }), {
          compress: false,
        });
        for (const part of parts.slice(0, -1)) socket.send(part, { compress });
      }
      socket.send(parts.at(-1)!, { compress }, (error) => {
        signal.removeEventListener("abort", aborted);
        if (error) reject(error);
        else resolve(true);
      });
    });
  };
  const sync = new PersonalSyncSocket({
    read: async (
      scope,
      cursor,
      signal,
      anchorItemId,
      selectedThreadId,
      atLeast,
      acceptDeferredWork,
    ) => {
      signal.throwIfAborted();
      try {
        return await reads.readCut(
          session,
          surface,
          scope,
          cursor,
          anchorItemId,
          selectedThreadId,
          { reader: sync, atLeast },
          acceptDeferredWork,
        );
      } catch (error) {
        if (error instanceof OpensteerError && ["forbidden", "unauthorized"].includes(error.code))
          socket.close(authorityCloseCode, "Deployment subscription forbidden");
        throw error;
      }
    },
    readLive: (scope, request) => options.liveText?.read(scope, request) ?? [],
    onFailure: options.logFailure,
    resourceRevisions: (kinds) => resources.revisions(kinds),
    send,
    close: (reason) => {
      if (socket.readyState === socket.OPEN) socket.close(1011, reason);
    },
  });
  const sink = {
    id: randomUUID(),
    send: async (message: HostToClientMessage, encoded?: () => string) => {
      const guard = realtime.guardRead(session.id);
      try {
        await send(
          encoded?.() ?? JSON.stringify(message),
          guard.current,
          AbortSignal.timeout(5_000),
        );
      } finally {
        guard.release();
      }
    },
    close: (code: number, reason: string) => socket.close(code, reason),
  };
  const unregister = realtime.registerConnection({
    userId: session.user.id,
    sessionId: session.id,
    ...(options.accountGrantId ? { accountGrantId: options.accountGrantId } : {}),
    sink,
    sync,
  });
  let closed = false;
  let cancelDeadline = () => {};
  let cancelRecheck = () => {};
  // The deadline always runs on its own timer, so a check that stalls can
  // never keep an expired socket registered. Only a confirmed later deadline
  // replaces it.
  const armExpiry = () => {
    cancelDeadline();
    cancelRecheck();
    const at = expires;
    cancelDeadline = scheduleWebSocketExpiration(at, endAtDeadline);
    const reauthenticate = options.reauthenticate;
    if (!reauthenticate) return;
    cancelRecheck = scheduleWebSocketExpiration(at - sessionRecheckLeadMilliseconds, () => {
      void reauthenticate()
        .catch(() => null)
        .then((renewed) => {
          if (closed || expires !== at || renewed?.id !== session.id) return;
          const next = deadline(renewed);
          if (next <= at) return;
          expires = next;
          armExpiry();
        });
    });
  };
  armExpiry();
  const close = () => {
    closed = true;
    cancelDeadline();
    cancelRecheck();
    unregister();
    sync.close("Personal socket closed");
    options.liveText?.followReaders();
  };
  socket.once("close", close);
  socket.once("error", close);
  socket.on("message", (bytes, binary) => {
    if (socket.readyState !== socket.OPEN) return;
    try {
      if (binary || Array.isArray(bytes)) throw new Error("Expected a text frame");
      const raw = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      if (raw.byteLength > personalClientFrameMaxBytes)
        throw new Error("Maximum client frame exceeded");
      const payload: unknown = JSON.parse(raw.toString("utf8"));
      // An app outside the window is told to update before anything else of its frame is read.
      const attaching = attachVersion.safeParse(payload);
      if (
        attaching.success &&
        negotiatedHostApiVersion(apiVersionHeaders(attaching.data.apiVersion), options.serves) ===
          null
      ) {
        socket.close(unsupportedVersionCloseCode, "Update Opensteer to connect to this Host.");
        return;
      }
      const parsed = ScopedClientMessageSchema.safeParse(payload);
      if (!parsed.success) throw parsed.error;
      const message = parsed.data;
      if (message.type === "client.ping") {
        void sink
          .send({ type: "host.pong", nonce: message.nonce })
          .catch(() => sync.close("Personal ping failed"));
        return;
      }
      if (message.type === "client.attach") {
        if (attached) throw new Error("Already attached");
        attached = true;
        options.onAttach?.(message.notificationsOnly === true);
        if (message.notificationsOnly) {
          sync.attach(message);
          return;
        }
        if (options.dispatchSend) void sink.send({ type: "host.sends" }).catch(() => undefined);
        if (options.sendsParts)
          void sink.send({ type: "host.parts", count: 0 }).catch(() => undefined);
        options.refreshOwner();
        if (message.interests.includes("machine")) options.probeMachines();
        if (message.expectedSessionId && message.expectedSessionId !== session.id) {
          sync.attach({
            ...message,
            cursor: undefined,
            installed: {},
            ...(message.selected ? { selected: { ...message.selected, cursor: undefined } } : {}),
          });
        } else sync.attach(message);
        options.liveText?.followReaders();
        for (const notice of options.attachedNotices?.(session.user.id) ?? [])
          void sink.send(notice).catch(() => undefined);
        return;
      }
      if (!attached) throw new Error("Attach before subscribing");
      switch (message.type) {
        case "client.workspace":
          realtime.setAnswers(sink, message.sessionId, message.screen ?? null);
          break;
        case "client.workspace.result":
          realtime.answered(sink, message.id, message.result);
          break;
        case "client.subscribe":
          sync.subscribe(message);
          options.liveText?.followReaders();
          break;
        case "client.unsubscribe":
          sync.unsubscribe(message);
          options.liveText?.followReaders();
          break;
        case "client.ack":
          sync.ack(message);
          break;
        case "client.resources.watch":
          if (message.interests.includes("owner-profile")) options.refreshOwner();
          if (message.interests.includes("machine")) options.probeMachines();
          sync.watchResources(message);
          break;
        case "client.live.resync":
          sync.resyncLive(message);
          break;
        case "client.anchor":
          sync.anchor(message);
          break;
        case "client.send": {
          if (!options.dispatchSend) throw new Error("This socket takes no messages");
          // Not awaited: pings are answered meanwhile. The work goes on when the socket dies; the
          // app then sends the message again under its key.
          const { id } = message;
          if (sending >= socketSendLimit) {
            socket.close(4009, "Personal socket is over capacity");
            break;
          }
          sending++;
          void options
            .dispatchSend(message)
            .then((answer) => sink.send({ type: "host.send.result", id, ...answer }))
            .catch(() => socket.close(1011, "Message answer failed"))
            .finally(() => sending--);
          break;
        }
      }
    } catch {
      socket.close(1008, "Invalid personal sync message");
    }
  });
}
