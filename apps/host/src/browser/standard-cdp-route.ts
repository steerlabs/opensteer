import type { TabId } from "@opensteer/core";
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
import { unversionedRoute } from "../server/unversioned-route.js";
import { browserGrantKey, type AgentLiveWork } from "../agent-work/agent-live-work.js";
import {
  cdpCommandRefusal,
  connectionAutoAttachParameters,
  connectionNestedAutoAttachRefusal,
  nestsAutoAttach,
} from "@opensteer/browser-runtime-core";
import {
  BrowserCdpConnectionEnded,
  BrowserCdpAuthorityUnconfirmed,
  StandardCdpFreshness,
  standardCdpAuthorityRefused as authorityRefused,
  standardCdpCheckDeadlineMs,
  standardCdpUnconfirmedMs,
  standardCdpUnconfirmedRetryMs as unconfirmedRetryMs,
  type BrowserService,
} from "./browser-service.js";
import {
  standardCdpConnectPrefix,
  type StandardCdpTicketClaims,
  type StandardCdpUpgrade,
  type StandardCdpPoolReservation,
} from "./standard-cdp-tickets.js";
import {
  RawCdpRequestSchema,
  standardCdpAdmissionMs,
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

type StandardCdpBrowser = Pick<BrowserService, "standardCdpTickets" | "attachStandardCdpForAgent">;

/**
 * What the route tells a connected agent's live work: each raw connection of a binding once the
 * browser admitted it, by the browser it reaches (`browserGrantKey`), and released once as the
 * relay ends (the agent is at work while one is attached); and the tab its commands reach.
 */
export interface StandardCdpLiveWork extends Pick<AgentLiveWork, "note"> {
  connectionOpened(bindingId: string, browser: string | null): (() => void) | undefined;
}

export function registerStandardCdpRoute(
  app: FastifyInstance,
  browser: StandardCdpBrowser,
  liveWork?: StandardCdpLiveWork,
  /**
   * A command leaving the Home for the browser: counted until the browser took it, or refused
   * (undefined) while this Home is sealed for a move (`SealedHome.admit`).
   */
  admitSend?: () => (() => void) | undefined,
): void {
  const upgrades = new WeakMap<object, { upgrade: StandardCdpUpgrade; transferred?: () => void }>();
  const liveByBinding = new Map<string, number>();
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
        const upgrade = params.success
          ? browser.standardCdpTickets?.consumeForUpgrade(params.data.ticket)
          : undefined;
        if (!upgrade) {
          void reply
            .code(401)
            .send({ error: "This browser connection link is invalid or expired." });
          return;
        }
        const entry: { upgrade: StandardCdpUpgrade; transferred?: () => void } = { upgrade };
        if (upgrade.pool) {
          const { pool } = upgrade;
          const end = () => {
            upgrades.delete(request);
            entry.transferred?.();
            pool.release();
          };
          const socket = request.raw.socket;
          socket.once("close", end);
          reply.raw.once("finish", end);
          entry.transferred = () => {
            socket.off("close", end);
            reply.raw.off("finish", end);
          };
        }
        upgrades.set(request, entry);
        done();
      },
    },
    (socket, request) => {
      const entry = upgrades.get(request);
      upgrades.delete(request);
      if (!entry) {
        closeStandardSocket(socket, 1008, "Browser attachment refused");
        return;
      }
      entry.transferred?.();
      const { claims, pool } = entry.upgrade;
      const binding = claims.authority.agentBindingId;
      const live = liveByBinding.get(binding) ?? 0;
      if (live >= standardCdpMaxLivePerBinding) {
        pool?.release();
        closeStandardSocket(socket, 1013, "Too many live browser connections for this task.");
        return;
      }
      liveByBinding.set(binding, live + 1);
      socket.once("close", () => {
        const remaining = (liveByBinding.get(binding) ?? 1) - 1;
        if (remaining) liveByBinding.set(binding, remaining);
        else liveByBinding.delete(binding);
      });
      relayStandardCdp(socket, claims, browser, pool, liveWork, admitSend);
    },
  );
}

function relayStandardCdp(
  socket: WebSocket,
  claims: StandardCdpTicketClaims,
  browser: StandardCdpBrowser,
  pool?: StandardCdpPoolReservation,
  liveWork?: StandardCdpLiveWork,
  admitSend?: () => (() => void) | undefined,
): void {
  const stopping = new AbortController();
  // The agent's work while the browser holds this attachment: counted once the browser admits
  // it, released once as the relay ends, whichever way it ends.
  let attachedWork: (() => void) | undefined;
  // A session ticket reaches one tab. A whole-context client can address any page.
  const tabId = claims.mode === "session" ? claims.facts.seed?.surfaceId : undefined;
  // Settled when the ticket was issued, from the one authority rule's resolution of its binding.
  const connectionWork = claims.facts.agentConnectionId !== null;
  const pending = new Map<string, number>();
  // Sessions the router opened as aliases of the browser root: their auto-attach is the root's.
  const rootAliases = new Set<string>();
  const aliasRequests = new Set<string>();
  let inBytes = 0;
  let outBytes = 0;
  let sending = Promise.resolve();
  let checking: Promise<void> | undefined;
  let recheck: NodeJS.Timeout | undefined;
  let refusalTimer: NodeJS.Timeout | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;

  const end = (code: number, reason: string) => {
    if (stopping.signal.aborted) return;
    stopping.abort();
    attachedWork?.();
    attachedWork = undefined;
    clearInterval(recheck);
    clearTimeout(refusalTimer);
    clearTimeout(expiryTimer);
    pending.clear();
    closeStandardSocket(socket, code, reason);
  };
  const overload = () => end(1013, "CDP relay overloaded");
  const send = (data: Buffer): Promise<void> =>
    new Promise((resolve, reject) => {
      if (stopping.signal.aborted || socket.readyState !== WebSocket.OPEN) {
        resolve();
        return;
      }
      socket.send(data, { binary: false }, (error) => (error ? reject(error) : resolve()));
    });
  // The last frame from the browser to have its turn: the next is handed over only after it.
  let delivered: Promise<void> = Promise.resolve();
  // When the authority checks stopped being answered; undefined while the last one was.
  // When the connection opened: its authority counts as confirmed from then until a check answers.
  const openedAt = Date.now();
  /** No positive check has begun for `standardCdpUnconfirmedMs`, whatever each check's deadline. */
  const unconfirmed = () =>
    Date.now() - (freshness.confirmedAt ?? openedAt) >= standardCdpUnconfirmedMs;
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
  const opening = pool
    ? browser.attachStandardCdpForAgent(claims, stopping.signal, initial.signal, pool)
    : browser.attachStandardCdpForAgent(claims, stopping.signal, initial.signal);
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
        const turn = delivered.then(() => confirmed);
        void turn
          .then(async () => {
            if (stopping.signal.aborted) return;
            const { id, sessionId, result } = replyId.parse(JSON.parse(frame.toString("utf8")));
            const key = id === undefined ? undefined : commandKey(id, sessionId);
            if (key !== undefined && aliasRequests.delete(key) && result?.sessionId)
              rootAliases.add(result.sessionId);
            await send(frame);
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
  socket.once("close", () => end(1000, "CDP disconnected"));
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
    pending.set(key, frame.length);
    inBytes += frame.length;
    if (request.method === "Target.attachToBrowserTarget" && !request.sessionId)
      aliasRequests.add(key);
    if (request.method === "Target.detachFromTarget") {
      const detached = request.params?.sessionId;
      if (typeof detached === "string") rootAliases.delete(detached);
    }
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
        const release = admitSend ? admitSend() : () => undefined;
        // Released on every path once the frame is sent or refused.
        try {
          const refusal =
            (release ? undefined : movingRefusal) ??
            cdpCommandRefusal(request.method, request.params, connectionWork) ??
            (connectionWork && nestsAutoAttach(request.method, request.params)
              ? connectionNestedAutoAttachRefusal
              : undefined);
          if (refusal) {
            await send(
              Buffer.from(
                JSON.stringify({
                  id: request.id,
                  sessionId: request.sessionId,
                  error: { code: -32000, message: refusal },
                }),
              ),
            );
            if (pending.has(key)) {
              inBytes -= pending.get(key)!;
              pending.delete(key);
            }
            return;
          }
          await confirm(attached.reauthorize);
          // Rechecked: the connection's work is in its tab now (in memory; a Run's is ignored).
          if (tabId !== undefined) liveWork?.note(claims.authority.agentBindingId, tabId as TabId);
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
      .catch((error: unknown) => endForAuthority(error, "Browser authority or runtime ended"));
  });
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
