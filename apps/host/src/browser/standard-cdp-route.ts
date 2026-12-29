import { BrowserConnectionLost } from "./hosted-cdp.js";
import { OpensteerError, type TabId } from "@opensteer/core";
import {
  standardCdpBufferedMaxBytes,
  standardCdpMaxPending,
  standardCdpMessageMaxBytes,
} from "@opensteer/protocol/standard-cdp";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import { delay } from "@opensteer/shared/delay";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { FastifyInstance } from "fastify";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import { installWebSocketLiveness } from "../server/websocket-liveness.js";
import { unversionedRoute } from "../server/unversioned-route.js";
import {
  OperationOutcomeUnknown,
  signInsUnavailable,
  type AgentWorkService,
} from "../agent-work/agent-work-service.js";
import { connectionBrokeDuringCommand } from "../../../runner/browser-harness/browser-command.mjs";
import { browserGrantKey, type AgentLiveWork } from "../agent-work/agent-live-work.js";
import {
  cdpCommandRefusal,
  connectionNestedCookiesRefusal,
  nestsCookies,
  usesCookies,
  connectionAutoAttachParameters,
  connectionNestedAutoAttachRefusal,
  nestsAutoAttach,
} from "@opensteer/browser-runtime-core";
import {
  BrowserCdpConnectionEnded,
  BrowserCdpAuthorityUnconfirmed,
  StandardCdpFreshness,
  BrowserRestarted,
  browserServiceClosing,
  BrowserRestartedDuringCommand,
  standardCdpAuthorityRefused as authorityRefused,
  standardCdpCheckDeadlineMs,
  standardCdpUnconfirmedMs,
  standardCdpUnconfirmedRetryMs as unconfirmedRetryMs,
  type BrowserService,
} from "./browser-service.js";
import { standardCdpConnectPrefix, type StandardCdpTicketClaims } from "./standard-cdp-tickets.js";
import {
  RawCdpRequestSchema,
  standardCdpAdmissionMs,
  standardCdpClientClosed,
  standardCdpMaxLivePerBinding,
} from "./standard-cdp-transport.js";

export const standardCdpRecheckMs = 2_000;
const authorityCheckMs = standardCdpRecheckMs / 2;
export { standardCdpUnconfirmedMs };
const ticketParams = z.object({ ticket: z.string() });
const replyId = z.object({
  id: z.number().int().nonnegative().optional(),
  sessionId: z.string().optional(),
  result: z.object({ sessionId: z.string().optional() }).loose().optional(),
});
const commandKey = (id: number, sessionId?: string) => JSON.stringify([id, sessionId]);

type MoveGate = Pick<import("../main-computer/sealed-home.js").SealedHome, "sealed" | "admit">;

type StandardCdpBrowser = Pick<BrowserService, "standardCdpTickets" | "attachStandardCdpForAgent">;

/**
 * What the route tells a connected agent's live work: each raw connection of a binding once the
 * browser admitted it, by the browser it reaches (`browserGrantKey`), and released once as the
 * relay ends; and the tab its commands reach.
 */
export interface StandardCdpLiveWork
  extends Pick<AgentLiveWork, "note">, Pick<AgentWorkService, "connectionOpened"> {}

export function registerStandardCdpRoute(
  app: FastifyInstance,
  browser: StandardCdpBrowser,
  liveWork?: StandardCdpLiveWork,
  /**
   * A command leaving the Home for the browser: counted until the browser took it, or refused
   * (undefined) while this Home is sealed for a move (`SealedHome.admit`).
   */
  gate?: MoveGate,
): void {
  const upgrades = new WeakMap<object, StandardCdpTicketClaims>();
  const liveByBinding = new Map<string, Set<ReturnType<typeof relayStandardCdp>>>();
  app.get(
    `${standardCdpConnectPrefix}:ticket`,
    {
      config: { ...unversionedRoute, browser: "api" },
      websocket: true,
      preValidation: (request, reply, done) => {
        if (!request.ws) {
          void reply.code(426).send({ error: "WebSocket required" });
          return;
        }
        const params = ticketParams.safeParse(request.params);
        const claims = params.success
          ? browser.standardCdpTickets?.consume(params.data.ticket)
          : undefined;
        if (!claims) {
          void reply
            .code(401)
            .send({ error: "This browser connection link is invalid or expired." });
          return;
        }
        upgrades.set(request, claims);
        done();
      },
    },
    (socket, request) => {
      const claims = upgrades.get(request);
      upgrades.delete(request);
      if (!claims) {
        closeStandardSocket(socket, 1008, "Browser attachment refused");
        return;
      }
      const binding = claims.authority.agentBindingId;
      const live = liveByBinding.get(binding) ?? new Set<ReturnType<typeof relayStandardCdp>>();
      for (const relay of live) relay.releaseIfClosing();
      if (live.size >= standardCdpMaxLivePerBinding) {
        const oldest = [...live].sort((a, b) => a.idleSince() - b.idleSince())[0]!;
        if (performance.now() - oldest.idleSince() < 60_000) {
          closeStandardSocket(socket, 1013, "Too many live browser connections for this task.");
          return;
        }
        oldest.retire();
      }
      const relay = relayStandardCdp(socket, claims, browser, liveWork, gate);
      live.add(relay);
      liveByBinding.set(binding, live);
      relay.signal.addEventListener(
        "abort",
        () => {
          live.delete(relay);
          if (!live.size) liveByBinding.delete(binding);
        },
        { once: true },
      );
    },
  );
}

function relayStandardCdp(
  socket: WebSocket,
  claims: StandardCdpTicketClaims,
  browser: StandardCdpBrowser,
  liveWork?: StandardCdpLiveWork,
  gate?: MoveGate,
) {
  installWebSocketLiveness(socket);
  const stopping = new AbortController();
  // The agent's work while the browser holds this attachment: counted once the browser admits
  // it, released once as the relay ends, whichever way it ends.
  let attachedWork: ReturnType<AgentWorkService["connectionOpened"]>;
  // A session ticket reaches one tab. A whole-context client can address any page.
  const tabId = claims.mode === "session" ? claims.facts.seed?.surfaceId : undefined;
  // Settled when the ticket was issued, from the one authority rule's resolution of its binding.
  const connectionWork = claims.facts.agentConnectionId !== null;
  const pending = new Map<string, number>();
  // Sessions the router opened as aliases of the browser root: their auto-attach is the root's.
  const rootAliases = new Set<string>();
  const aliasRequests = new Set<string>();
  /** A connected agent's reads of the browser's cookies, until one of them was noted. */
  const cookieReads = new Map<string, () => Promise<void>>();
  let copyNoted = false;
  let changeNoted = false;
  /** Without the note the agent is not given the answer: the connection ends instead. */
  const noteCopy = async (frame: Buffer) => {
    if (copyNoted || !cookieReads.size || stopping.signal.aborted) return;
    const { id, sessionId, result } = replyId.parse(JSON.parse(frame.toString("utf8")));
    const copied = id === undefined ? undefined : cookieReads.get(commandKey(id, sessionId));
    if (!copied) return;
    cookieReads.delete(commandKey(id!, sessionId));
    if (!result) return;
    await copied();
    copyNoted = true;
    cookieReads.clear();
  };
  let inBytes = 0;
  let outBytes = 0;
  let sending = Promise.resolve();
  let checking: Promise<void> | undefined;
  let recheck: NodeJS.Timeout | undefined;
  let refusalTimer: NodeJS.Timeout | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;

  const end = (code: number, reason: string, orderly = false) => {
    if (stopping.signal.aborted) return;
    stopping.abort(orderly ? standardCdpClientClosed : undefined);
    attachedWork?.release();
    attachedWork = undefined;
    clearInterval(recheck);
    clearTimeout(refusalTimer);
    clearTimeout(expiryTimer);
    pending.clear();
    closeStandardSocket(socket, code, reason);
  };
  const overload = () => end(1013, "CDP relay overloaded");
  const send = (data: Buffer, answer = true): Promise<void> =>
    new Promise((resolve, reject) => {
      if (stopping.signal.aborted || socket.readyState !== WebSocket.OPEN) {
        resolve();
        return;
      }
      socket.send(data, { binary: false }, (error) => {
        if (error) return reject(error);
        const now = performance.now();
        if (answer || now - lastCommand < eventActivityMs) lastFrame = now;
        resolve();
      });
    });
  // The last frame from the browser to have its turn: the next is handed over only after it.
  let delivered: Promise<void> = Promise.resolve();
  // When the connection opened: its authority counts as confirmed from then until a check answers.
  const openedAt = performance.now();
  const eventActivityMs = 10 * 60_000;
  let lastCommand = openedAt;
  let lastFrame = openedAt;
  /** No positive check has begun for `standardCdpUnconfirmedMs`, whatever each check's deadline. */
  const unconfirmed = () =>
    performance.now() - (freshness.confirmedAt ?? openedAt) >= standardCdpUnconfirmedMs;
  /**
   * A positive answer before anything passes: a refusal throws at once; a check that does not
   * answer is asked again until one does, or until the connection has gone unconfirmed too long
   * (`BrowserCdpAuthorityUnconfirmed`). Every frame and command waiting on it awaits one loop.
   */
  let confirming: Promise<void> | undefined;
  const confirm = (verify: (signal?: AbortSignal) => Promise<void>): Promise<void> =>
    // Fresh from the periodic recheck: the frame passes without asking the store.
    freshness.fresh
      ? Promise.resolve()
      : (confirming ??= (async () => {
          for (;;) {
            try {
              await authorize(verify);
              return;
            } catch (error) {
              if (stopping.signal.aborted || authorityRefused(error)) throw error;
              if (unconfirmed()) throw new BrowserCdpAuthorityUnconfirmed();
            }
            await delay(unconfirmedRetryMs, stopping.signal);
          }
        })().finally(() => {
          confirming = undefined;
        }));
  /** The close for an authority that ended the connection, named by its cause. */
  const endForAuthority = (error: unknown, otherwise: string) => {
    if (error instanceof BrowserCdpAuthorityUnconfirmed)
      end(1008, "Browser authority could not be confirmed");
    else if (authorityRefused(error)) end(1008, "Browser authority ended");
    else end(1008, otherwise);
  };
  const freshness = new StandardCdpFreshness();
  const authorize = (verify: (signal?: AbortSignal) => Promise<void>) => {
    const check = AbortSignal.timeout(standardCdpCheckDeadlineMs);
    checking ??= freshness
      .confirm(() =>
        withTimeout(verify(AbortSignal.any([check, stopping.signal])), standardCdpCheckDeadlineMs, {
          signal: stopping.signal,
          timeoutError: () => new Error("Browser authority could not be rechecked."),
        }),
      )
      .finally(() => {
        checking = undefined;
      });
    return checking;
  };
  const initial = new AbortController();
  const opening = browser.attachStandardCdpForAgent(claims, stopping.signal, initial.signal);

  void opening.then(
    (attached) => {
      if (initial.signal.aborted || stopping.signal.aborted) attached.close();
    },
    () => undefined,
  );
  const ready = withTimeout(opening, standardCdpAdmissionMs, {
    signal: stopping.signal,
    timeoutError: () => {
      const error = new BrowserCdpConnectionEnded("Browser attachment admission timed out.");
      initial.abort(error);
      return error;
    },
  }).then(
    (attached) => {
      if (stopping.signal.aborted) {
        attached.close();
        return undefined;
      }
      const ended = () => {
        if (attached.signal.reason === 1013) overload();
        else if (
          attached.signal.reason instanceof BrowserRestarted ||
          attached.signal.reason instanceof BrowserRestartedDuringCommand
        )
          end(1011, attached.signal.reason.message);
        else if (attached.signal.reason instanceof OperationOutcomeUnknown)
          end(1011, connectionBrokeDuringCommand);
        else if (attached.signal.reason === browserServiceClosing)
          end(1001, "Host is shutting down");
        else if (attached.signal.reason instanceof BrowserCdpConnectionEnded)
          end(1008, "Browser authority ended");
        else if (attached.signal.reason instanceof BrowserConnectionLost)
          end(1011, "Browser connection interrupted");
        else end(1000, "Browser attachment ended");
      };
      attached.signal.addEventListener("abort", ended, { once: true });
      if (attached.signal.aborted) {
        ended();
        return undefined;
      }
      // Admitted: from here the agent controls this browser through it, until `end`.
      attachedWork = liveWork?.connectionOpened(
        claims.authority.agentBindingId,
        browserGrantKey(
          claims.facts.profileId
            ? { kind: "browser-profile", profileId: claims.facts.profileId }
            : { kind: "none" },
        ),
        claims.browserSessionId,
      );
      attached.onFrame((frame) => {
        if (stopping.signal.aborted) return;
        // Frames waiting to go back to the agent are bounded by their bytes, as the Home's memory
        // is; how many a page sends while a check is slow is the page's business.
        if (
          frame.length > standardCdpMessageMaxBytes ||
          inBytes + outBytes + frame.length > standardCdpBufferedMaxBytes
        ) {
          overload();
          return;
        }
        outBytes += frame.length;
        // Each frame waits for a positive check (joining the one in flight), and is handed to the
        // agent only after the frame before it: a retried check never lets a later frame overtake.
        const confirmed = confirm(attached.reauthorize);
        const turn = delivered.then(() => confirmed).then(() => noteCopy(frame));
        void turn
          .then(async () => {
            if (stopping.signal.aborted) return;
            const { id, sessionId, result } = replyId.parse(JSON.parse(frame.toString("utf8")));
            const key = id === undefined ? undefined : commandKey(id, sessionId);
            if (key !== undefined && aliasRequests.delete(key) && result?.sessionId)
              rootAliases.add(result.sessionId);
            await send(frame, key !== undefined && pending.has(key));
            if (key !== undefined && pending.has(key)) {
              inBytes -= pending.get(key)!;
              pending.delete(key);
            }
          })
          .catch((error: unknown) => endForAuthority(error, "Browser authority ended"))
          .finally(() => {
            outBytes -= frame.length;
          });
        delivered = turn.then(
          () => undefined,
          () => undefined,
        );
      });
      recheck = setInterval(() => {
        if (gate?.sealed()) return end(1008, movingRefusal);
        if (!stopping.signal.aborted)
          void authorize(attached.reauthorize).then(
            () => {},
            (error: unknown) => {
              if (authorityRefused(error)) end(1008, "Browser authority ended");
              else if (unconfirmed()) end(1008, "Browser authority could not be confirmed");
            },
          );
      }, authorityCheckMs);
      recheck.unref();
      return attached;
    },
    (error: unknown) => {
      if (stopping.signal.aborted) return undefined;
      refusalTimer = setTimeout(() => end(1008, "Browser attachment refused"), 10_000);
      refusalTimer.unref();
      return error instanceof BrowserCdpConnectionEnded
        ? error.message
        : "Browser attachment refused.";
    },
  );

  if (claims.authority.expiresAt !== undefined) {
    expiryTimer = setTimeout(
      () => end(1008, "Browser authority expired"),
      Math.min(2_147_483_647, Math.max(0, claims.authority.expiresAt - Date.now())),
    );
    expiryTimer.unref();
  }
  socket.once("close", (code) => end(1000, "CDP disconnected", code === 1000 || code === 1005));
  socket.on("error", () => end(1011, "CDP transport failed"));
  socket.on("message", (raw: RawData, binary: boolean) => {
    if (stopping.signal.aborted) return;
    const frame = rawDataBuffer(raw);
    if (binary) {
      end(1003, "CDP requires JSON text");
      return;
    }
    if (frame.length > standardCdpMessageMaxBytes) {
      end(1009, "CDP message too large");
      return;
    }
    if (
      inBytes + outBytes + frame.length > standardCdpBufferedMaxBytes ||
      pending.size >= standardCdpMaxPending
    ) {
      overload();
      return;
    }
    let request: z.infer<typeof RawCdpRequestSchema>;
    try {
      request = RawCdpRequestSchema.parse(JSON.parse(frame.toString("utf8")));
    } catch {
      end(1007, "Invalid CDP command");
      return;
    }
    const key = commandKey(request.id, request.sessionId);
    if (pending.has(key)) {
      end(1007, "Duplicate pending CDP command");
      return;
    }
    lastCommand = performance.now();
    lastFrame = lastCommand;
    pending.set(key, frame.length);
    inBytes += frame.length;
    if (request.method === "Target.attachToBrowserTarget" && !request.sessionId)
      aliasRequests.add(key);
    if (request.method === "Target.detachFromTarget") {
      const detached = request.params?.sessionId;
      if (typeof detached === "string") rootAliases.delete(detached);
    }
    const refuse = async (message: string) => {
      await send(
        Buffer.from(
          JSON.stringify({
            id: request.id,
            sessionId: request.sessionId,
            error: { code: -32000, message },
          }),
        ),
      );
      if (pending.has(key)) {
        inBytes -= pending.get(key)!;
        pending.delete(key);
      }
    };
    const fail = (error: unknown) => endForAuthority(error, "Browser authority or runtime ended");
    const forward = () => {
      sending = sending
        .then(async () => {
          const attached = await ready;
          if (!attached || stopping.signal.aborted) return;
          if (typeof attached === "string") {
            const data = Buffer.from(
              JSON.stringify({
                id: request.id,
                sessionId: request.sessionId,
                error: { code: -32000, message: attached },
              }),
            );
            await send(data);
            end(1008, "Browser attachment refused");
            return;
          }
          // Refused here for every runtime, before anything reaches the browser.
          // The method list itself is the runtime router's, whose standard client also admits the
          // whole-context branch; a connection's page auto-attach is limited here as well, so a
          // runtime of any version receives it limited.
          const release = gate ? gate.admit("an agent's browser connection") : () => undefined;
          // Released on every path once the frame is sent or refused.
          try {
            const refusal =
              (release ? undefined : movingRefusal) ??
              cdpCommandRefusal(request.method, request.params, connectionWork) ??
              (connectionWork && nestsAutoAttach(request.method, request.params)
                ? connectionNestedAutoAttachRefusal
                : connectionWork && nestsCookies(request.method, request.params)
                  ? connectionNestedCookiesRefusal
                  : undefined);
            if (refusal) return await refuse(refusal);
            await confirm(attached.reauthorize);
            if (connectionWork && usesCookies(request.method)) {
              const signIns = attachedWork?.signIns;
              if (!signIns) return await refuse(signInsUnavailable);
              const allowed = await signIns.allowed().catch(() => null);
              if (allowed === null) return await refuse(signInsUnavailable);
              if (!allowed) {
                // Other commands go on while this one waits. A yes is read again before it leaves.
                void signIns
                  .ask()
                  .then(forward, (error: unknown) =>
                    refuse(error instanceof OpensteerError ? error.message : signInsUnavailable),
                  )
                  .catch(fail);
                return;
              }
              if (request.method.endsWith(".getCookies")) {
                if (!copyNoted) cookieReads.set(key, signIns.copied);
              } else if (!changeNoted) {
                // Before it leaves: a client can go before the browser answers.
                await signIns.changed();
                changeNoted = true;
              }
            }
            attachedWork?.activity();
            // Rechecked: the connection's work is in its tab now (in memory; a Run's is ignored).
            if (tabId !== undefined)
              liveWork?.note(claims.authority.agentBindingId, tabId as TabId);
            const sent =
              connectionWork &&
              request.method === "Target.setAutoAttach" &&
              request.sessionId &&
              !rootAliases.has(request.sessionId)
                ? Buffer.from(
                    JSON.stringify({
                      ...request,
                      params: connectionAutoAttachParameters(request.params),
                    }),
                    "utf8",
                  )
                : frame;
            if (!stopping.signal.aborted) await attached.send(sent);
          } finally {
            release?.();
          }
        })
        .catch(fail);
    };
    forward();
  });
  return {
    signal: stopping.signal,
    // A page can keep sending events long after its client has stopped working.
    idleSince: () =>
      pending.size || (outBytes && performance.now() - lastCommand < eventActivityMs)
        ? Infinity
        : lastFrame,
    releaseIfClosing: () => {
      if (socket.readyState !== WebSocket.OPEN) end(1000, "CDP disconnected");
    },
    retire: () => end(1000, "Idle browser connection closed to make room for a new connection."),
  };
}

/** While this Home is sealed for a move nothing an agent does here reaches the browser. */
const movingRefusal = "Opensteer is moving to another computer. Try again in a moment.";

function closeStandardSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
  if (socket.readyState !== WebSocket.CLOSED) {
    const hardClose = setTimeout(() => socket.terminate(), 1_000);
    hardClose.unref();
    socket.once("close", () => clearTimeout(hardClose));
  }
}
