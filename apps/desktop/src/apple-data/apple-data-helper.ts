import type { Socket } from "node:net";
import {
  AppleDataHelperReplySchema,
  AppleDataPluginsCancelResultSchema,
  ComputerUseDataStatusResultSchema,
  appleDataHelperMaxFrameBytes,
  appleDataHelperProtocolVersion,
  computerUseMaxTimeoutMs,
  computerUseOutOfTimeSentence,
  computerUseRequestMayHaveEffect,
  type AppleDataBridgeMethod,
  type AppleDataHelperMethod,
  type ComputerUseDataGrant,
  type ComputerUseDataGrants,
} from "@opensteer/protocol";
import {
  LengthPrefixedJsonReader,
  encodeLengthPrefixedJson,
} from "@opensteer/shared/lengthPrefixedJson";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  ComputerUseHelperFailure,
  computerUseHelperAnswerGraceMs,
  untilComputerUseDeadline,
} from "../computer-use/helper-client.js";
import type { AppleDataPluginCall } from "../computer-use/computer-use-bridge-server.js";
import { SignedHelperReplaced, connectSignedHelper } from "../signed-helpers/connect.js";
import {
  defaultSignedHelperRun,
  readBundleInfo,
  readBundleVersion,
  type InstalledSignedHelper,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";
import {
  appleDataHelperIdentity,
  appleDataHelperTeamId,
  ensureAppleDataHelperInstalled,
} from "./install.js";
import {
  appleDataHelperAppPath,
  appleDataHelperLockPath,
  appleDataHelperSocketPath,
} from "./paths.js";

/** What installing, launching and verifying the helper may take, whoever waits on it. */
const connectTimeoutMs = 15_000;
const defaultRequestTimeoutMs = 30_000;
const defaultIdleDisconnectMs = 60_000;
const defaultExitTimeoutMs = 1_000;
/** How long stopping a plugin call waits for the helper to say whether it stopped. */
const pluginStopTimeoutMs = 3_000;
const cancelledSentence = "The request was cancelled.";

/**
 * A Mac with no helper installed: it has never been asked, so each grant is
 * one the person can allow from here. Full Disk Access is never requestable;
 * only System Settings grants it, where the helper's first refused probe lists
 * it.
 */
const notSetUpDataGrants: ComputerUseDataGrants = {
  automation: "requestable",
  calendars: "requestable",
  contacts: "requestable",
  "full-disk-access": "denied",
  reminders: "requestable",
};

export interface AppleDataHelperOptions {
  /** Settles before this helper is first installed or launched; see `earlier-helper.ts`. */
  readonly beforeInstall?: () => Promise<void>;
  /** The helper this build ships, already resolved for packaged/development. */
  readonly bundledAppPath: () => string;
  /** A development desktop uses the development helper, its folder and its grants. */
  readonly development: boolean;
  /** False where this launch runs no native helpers: not a Mac, or a trial. */
  readonly enabled: boolean;
  /** How long quitting waits for the helper to take `helper.exit`. */
  readonly exitTimeoutMs?: number;
  readonly homeDirectory?: string;
  readonly idleDisconnectMs?: number;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  /** The clock every request deadline is read against. */
  readonly now?: () => number;
  readonly run?: SignedHelperProcess;
}

interface PendingRequest {
  readonly mayHaveEffect: boolean;
  readonly reject: (error: Error) => void;
  readonly resolve: (result: unknown) => void;
  readonly socket: Socket;
  readonly replied: (() => void) | undefined;
}

/** What a request may be told of as it goes. */
interface SendHooks {
  /** Read in the same turn the frame would be written; false and it never is. */
  readonly proceed?: () => boolean;
  /** The frame was written on `socket` as `id`. */
  readonly written?: (socket: Socket, id: number) => void;
  /** The helper's own answer was read, before the request settles with it. */
  readonly replied?: () => void;
}

/**
 * This desktop's one connection to `Opensteer Apple Data`, the app that holds
 * the Contacts, Calendars, Reminders, Automation and Full Disk Access grants.
 * Every slot's Runner reaches it through the computer use bridge.
 *
 * Reading readiness never installs the helper, nor launches one that already
 * said what it holds; real work does both. The connection goes again once it
 * has been idle, so the helper's own idle quit can happen, and the helper
 * quits by itself when Full Disk Access reaches it: the next request
 * reconnects either way.
 */
export class AppleDataHelper {
  readonly #options: AppleDataHelperOptions;
  readonly #now: () => number;
  readonly #pending = new Map<number, PendingRequest>();
  #socket: Socket | null = null;
  #connecting: Promise<Socket> | null = null;
  #nextId = 0;
  /** Requests under way, connecting included. */
  #active = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The grants as last reported since this app started, if they were. */
  #lastKnownGrants: ComputerUseDataGrants | null = null;
  /** Whether this app ever reached a helper, which quitting then asks to go too. */
  #used = false;
  #stopped = false;

  constructor(options: AppleDataHelperOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** The grants, read without prompting, for somebody at this Mac. */
  async dataGrants(): Promise<ComputerUseDataGrants> {
    return await this.#readGrants("data.status", {});
  }

  /**
   * Asks macOS for the one grant the person chose. Only somebody at this
   * keyboard reaches it; the bridge refuses it from every Runner. macOS's
   * question waits for that person, so it has the longest deadline there is.
   */
  async requestDataGrant(grant: ComputerUseDataGrant): Promise<ComputerUseDataGrants> {
    return await this.#readGrants("data.request", { grant }, this.#now() + computerUseMaxTimeoutMs);
  }

  /** The grants as a Runner's status probe may read them; `fresh` never answers from memory. */
  async readinessDataGrants(options: {
    readonly deadline: number;
    readonly fresh?: boolean | undefined;
  }): Promise<ComputerUseDataGrants> {
    this.#assertEnabled();
    if (this.#socket) {
      // Straight to the helper: a probe is no reason to keep an idle connection.
      const result = await this.#send(this.#socket, "data.status", {}, options.deadline);
      return this.#rememberGrants(result);
    }
    if (this.#lastKnownGrants && !options.fresh) return this.#lastKnownGrants;
    const installed = await readBundleVersion(
      this.#options.run ?? defaultSignedHelperRun,
      appleDataHelperAppPath(this.#options.development, this.#options.homeDirectory),
    );
    if (installed === null) return notSetUpDataGrants;
    return await this.#readGrants("data.status", {}, options.deadline);
  }

  /**
   * Whether a plugin's message would reach a helper that speaks this app's protocol, as far as
   * can be known without installing or launching one. Grants do not count: a tool says which is
   * missing.
   */
  async servesPlugins(): Promise<boolean> {
    const { bundledAppPath, development, enabled, homeDirectory } = this.#options;
    if (!enabled || this.#stopped) return false;
    if (this.#socket) return true;
    const run = this.#options.run ?? defaultSignedHelperRun;
    const [bundled, installed] = await Promise.all([
      readBundleInfo(run, bundledAppPath()),
      readBundleInfo(run, appleDataHelperAppPath(development, homeDirectory)),
    ]);
    // A missing or older one is put in place by the first request; a newer Opensteer's stays.
    return (
      bundled?.protocolVersion === appleDataHelperProtocolVersion &&
      (installed?.protocolVersion ?? 0) <= appleDataHelperProtocolVersion
    );
  }

  /** The person may have changed a grant: the next probe asks the helper again. */
  forgetGrants(): void {
    this.#lastKnownGrants = null;
  }

  /** One request, whose answer the caller reads with the method's result schema. */
  async request(
    method: AppleDataBridgeMethod,
    params: unknown,
    options: { readonly deadline?: number } = {},
  ): Promise<unknown> {
    return await this.#request(
      method,
      params,
      options.deadline ?? this.#now() + defaultRequestTimeoutMs,
    );
  }

  async #request(
    method: AppleDataBridgeMethod,
    params: unknown,
    deadline: number,
    hooks: SendHooks = {},
  ): Promise<unknown> {
    this.#assertEnabled();
    // Nothing is installed or launched for a request that can no longer use it.
    if (deadline <= this.#now())
      throw new ComputerUseHelperFailure("failed", computerUseOutOfTimeSentence);
    this.#active += 1;
    this.#cancelIdleDisconnect();
    try {
      if (hooks.proceed?.() === false)
        throw new ComputerUseHelperFailure("failed", cancelledSentence);
      const socket = await untilComputerUseDeadline(this.#connect(), deadline, this.#now);
      return await this.#send(socket, method, params, deadline, hooks);
    } finally {
      this.#active -= 1;
      this.#scheduleIdleDisconnect();
    }
  }

  /**
   * One `plugins.mcp` call that can be stopped: `signal`, when it aborts, stops it too. The
   * helper fences the call's changes, so a stopped call that had not started one never does.
   */
  pluginCall(
    params: unknown,
    options: { readonly deadline: number; readonly signal?: AbortSignal },
  ): AppleDataPluginCall {
    let stopping = false;
    let sent: { readonly socket: Socket; readonly id: number } | undefined;
    let replied = false;
    let stopped: Promise<boolean> | undefined;
    const answer = this.#request("plugins.mcp", params, options.deadline, {
      proceed: () => !stopping,
      written: (socket, id) => {
        sent = { socket, id };
      },
      replied: () => {
        replied = true;
      },
    });
    const stop = async (): Promise<boolean> => {
      // Never written, and now never will be.
      if (!sent) {
        stopping = true;
        return true;
      }
      const { socket, id } = sent;
      stopped ??= (async () => {
        if (replied) return true;
        // The helper stops what that connection sent once it sees it go, but a change already
        // under way goes on.
        if (socket.destroyed) return false;
        try {
          const result = await this.#send(
            socket,
            "plugins.cancel",
            { requestId: id },
            this.#now() + pluginStopTimeoutMs,
          );
          return AppleDataPluginsCancelResultSchema.parse(result).stopped || replied;
        } catch {
          return replied;
        }
      })();
      return await stopped;
    };
    if (options.signal?.aborted) void stop();
    else options.signal?.addEventListener("abort", () => void stop(), { once: true });
    return { answer, stop };
  }

  /**
   * This app is quitting. The helper is asked to go with it, and answers no
   * when another Opensteer still uses it; quitting never waits longer than
   * `exitTimeoutMs`, and nothing is launched to be asked.
   */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#cancelIdleDisconnect();
    if (this.#used) {
      const limit = this.#options.exitTimeoutMs ?? defaultExitTimeoutMs;
      const outcome = await withTimeout(this.#askToExit(limit), limit, {
        timeoutError: () => new Error("unanswered"),
      }).catch((error: unknown) => (error instanceof Error ? error.message : "failed"));
      this.#options.log?.("desktop.apple-data.helper-exit", { outcome });
    }
    this.#socket?.destroy();
  }

  async #askToExit(limit: number): Promise<string> {
    const socket = this.#socket ?? (await this.#open(null));
    if (!socket) return "not-running";
    const result = await this.#send(socket, "helper.exit", {}, this.#now() + limit);
    return (result as { readonly exiting?: unknown }).exiting === true ? "exiting" : "staying";
  }

  async #readGrants(
    method: "data.status" | "data.request",
    params: unknown,
    deadline?: number,
  ): Promise<ComputerUseDataGrants> {
    return this.#rememberGrants(
      await this.request(method, params, deadline === undefined ? {} : { deadline }),
    );
  }

  #rememberGrants(result: unknown): ComputerUseDataGrants {
    const parsed = ComputerUseDataStatusResultSchema.safeParse(result);
    if (!parsed.success)
      throw new ComputerUseHelperFailure(
        "failed",
        "Opensteer Apple Data gave an unreadable answer.",
      );
    this.#lastKnownGrants = parsed.data.grants;
    return parsed.data.grants;
  }

  #assertEnabled(): void {
    if (!this.#options.enabled)
      throw new ComputerUseHelperFailure("unsupported", "This Opensteer does not run Mac apps.");
    if (this.#stopped) throw shuttingDown();
  }

  async #connect(): Promise<Socket> {
    if (this.#socket) return this.#socket;
    this.#connecting ??= (async () => {
      const { development, homeDirectory, log, run } = this.#options;
      await this.#options.beforeInstall?.();
      const installed = await ensureAppleDataHelperInstalled({
        bundledAppPath: this.#options.bundledAppPath(),
        deadline: { at: Date.now() + connectTimeoutMs },
        development,
        homeDirectory,
        log,
        run,
      });
      if (installed.protocolVersion !== appleDataHelperProtocolVersion)
        throw incompatible(installed.protocolVersion);
      if (this.#stopped) throw shuttingDown();
      const socket = await this.#open(installed);
      if (!socket) throw new Error("Opensteer Apple Data did not start");
      return socket;
    })()
      .catch((error: unknown) => {
        if (error instanceof ComputerUseHelperFailure) throw error;
        if (error instanceof SignedHelperReplaced) throw incompatible(error.protocolVersion);
        this.#options.log?.("desktop.apple-data.helper-unreachable", {
          message: error instanceof Error ? error.message : "unknown",
        });
        throw new ComputerUseHelperFailure(
          "failed",
          "Opensteer Apple Data could not be started on this Mac.",
          { cause: error },
        );
      })
      .finally(() => {
        this.#connecting = null;
      });
    return await this.#connecting;
  }

  async #open(installed: InstalledSignedHelper | null): Promise<Socket | null> {
    const { development, homeDirectory, run } = this.#options;
    // Quitting ends the attempt that would launch a helper, never the one that
    // only looks for the running one.
    const socket = await connectSignedHelper({
      bundledAppPath: this.#options.bundledAppPath(),
      cancelled: () => installed !== null && this.#stopped,
      deadline: { at: Date.now() + connectTimeoutMs },
      identity: appleDataHelperIdentity(development),
      installed,
      lockPath: appleDataHelperLockPath(development, homeDirectory),
      ...(run === undefined ? {} : { run }),
      socketPath: appleDataHelperSocketPath(development, homeDirectory),
      teamId: appleDataHelperTeamId(development),
    });
    if (socket) this.#attach(socket);
    return socket;
  }

  #attach(socket: Socket): void {
    this.#socket = socket;
    this.#used = true;
    const reader = new LengthPrefixedJsonReader(appleDataHelperMaxFrameBytes);
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of reader.push(chunk)) {
          const reply = AppleDataHelperReplySchema.parse(frame);
          const pending = this.#pending.get(reply.id);
          // An answer past its deadline: whoever asked has been told.
          if (!pending) continue;
          this.#pending.delete(reply.id);
          pending.replied?.();
          if ("error" in reply)
            pending.reject(new ComputerUseHelperFailure(reply.error.code, reply.error.message));
          else pending.resolve(reply.result);
        }
      } catch {
        this.#options.log?.("desktop.apple-data.helper-frame-invalid");
        socket.destroy();
      }
    });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      if (this.#socket === socket) this.#socket = null;
      for (const [id, pending] of this.#pending) {
        if (pending.socket !== socket) continue;
        this.#pending.delete(id);
        pending.reject(
          unanswered(
            pending.mayHaveEffect,
            "Opensteer lost its connection to Opensteer Apple Data.",
          ),
        );
      }
    });
    // Lending a socket to the peer verifier pauses its readable side.
    socket.resume();
  }

  async #send(
    socket: Socket,
    method: AppleDataHelperMethod,
    params: unknown,
    deadline: number,
    hooks: SendHooks = {},
  ): Promise<unknown> {
    const left = deadline - this.#now();
    if (left <= 0) throw new ComputerUseHelperFailure("failed", computerUseOutOfTimeSentence);
    this.#nextId += 1;
    const id = this.#nextId;
    let frame: Buffer;
    try {
      frame = encodeLengthPrefixedJson(
        { id, method, params, timeoutMs: Math.min(computerUseMaxTimeoutMs, Math.ceil(left)) },
        appleDataHelperMaxFrameBytes,
      );
    } catch (error) {
      throw new ComputerUseHelperFailure("failed", "That request is too large.", { cause: error });
    }
    const mayHaveEffect = computerUseRequestMayHaveEffect(method, params);
    const answer = new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { mayHaveEffect, reject, resolve, socket, replied: hooks.replied });
      if (hooks.proceed?.() === false) {
        this.#pending.delete(id);
        reject(new ComputerUseHelperFailure("failed", cancelledSentence));
      } else if (socket.destroyed) {
        this.#pending.delete(id);
        reject(
          new ComputerUseHelperFailure(
            "failed",
            "Opensteer lost its connection to Opensteer Apple Data.",
          ),
        );
      } else {
        socket.write(frame);
        hooks.written?.(socket, id);
      }
    });
    try {
      // The helper answers by its deadline; only one that is wedged, or whose
      // answer was lost, outlives the grace.
      return await withTimeout(answer, left + computerUseHelperAnswerGraceMs, {
        timeoutError: () =>
          unanswered(mayHaveEffect, "Opensteer Apple Data did not answer in time."),
      });
    } finally {
      this.#pending.delete(id);
    }
  }

  #cancelIdleDisconnect(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #scheduleIdleDisconnect(): void {
    this.#cancelIdleDisconnect();
    if (this.#stopped || this.#active > 0 || !this.#socket) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#active > 0 || this.#pending.size > 0) {
        this.#scheduleIdleDisconnect();
        return;
      }
      this.#socket?.destroy();
    }, this.#options.idleDisconnectMs ?? defaultIdleDisconnectMs);
    this.#idleTimer.unref();
  }
}

function incompatible(protocolVersion: number | null): ComputerUseHelperFailure {
  return new ComputerUseHelperFailure(
    "incompatible-version",
    (protocolVersion ?? 0) < appleDataHelperProtocolVersion
      ? "Opensteer is updating Opensteer Apple Data on this Mac. Try again in a moment."
      : "Update Opensteer to use this Mac's apps.",
  );
}

/** A change whose answer never came may have happened, so it is never a clean failure. */
function unanswered(mayHaveEffect: boolean, sentence: string): ComputerUseHelperFailure {
  return mayHaveEffect
    ? new ComputerUseHelperFailure(
        "outcome-unknown",
        `${sentence} The change may already have been made.`,
      )
    : new ComputerUseHelperFailure("failed", sentence);
}

function shuttingDown(): ComputerUseHelperFailure {
  return new ComputerUseHelperFailure("failed", "Opensteer is shutting down on this Mac.");
}

/** Beside computer use's step, whose bridges carry the Runners' requests here. */
export function appleDataShutdownStep(helper: Pick<AppleDataHelper, "stop">) {
  return {
    component: "apple-data",
    step: "stop",
    order: 50,
    timeoutMs: 2_000,
    stop: () => helper.stop(),
  } as const;
}
