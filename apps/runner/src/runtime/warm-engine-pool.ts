import { createHash } from "node:crypto";
import { platform, totalmem } from "node:os";
import type { RunnerCommand } from "@opensteer/protocol";
import type { HarnessCapabilities, HarnessSkillPlan } from "@opensteer/harness";
import type { HarnessInstanceId, ThreadId } from "@opensteer/core";
import type { HarnessSession } from "@opensteer/harness";
import type { BrowserCdpRelay } from "../browser/browser-cdp-relay.js";
import type { CredentialProxy } from "../credentials/credential-proxy.js";
import type { RunCredentials } from "../credentials/run-credentials.js";
import type { MachineAccessSetup } from "../shell/machine-access-setup.js";

/**
 * An engine kept running between the Runs of one Thread, with everything it
 * was started with: its credential proxy and browser relay, whose URLs and
 * secret it holds, its machine-access launch directory, its containment
 * scope, and the skills directory it reads.
 */
export interface WarmEngine {
  /** The Run whose authority the proxy and relay carry; none while idle. */
  readonly authority: { credentials: RunCredentials | undefined };
  readonly browserCdpRelay: BrowserCdpRelay;
  readonly browserCdpUrl: string;
  readonly credentialProxy: CredentialProxy;
  readonly harnessInstanceId: HarnessInstanceId;
  /** What the engine was started with; a Run with any other key starts its own. */
  readonly key: string;
  /** The session's own lifetime, which outlasts each Run's. */
  readonly lifetime: AbortController;
  /**
   * The launch directory the engine reaches other computers through, fixed
   * when it started; its relay is suspended while the engine is idle.
   */
  readonly machineAccess: MachineAccessSetup | undefined;
  readonly proxied: {
    readonly secret: string;
    readonly urls: Readonly<Record<"agent-tools", string>>;
  };
  /** The containment scope of every process the engine started. */
  readonly scope: string;
  readonly session: HarnessSession;
  readonly threadId: ThreadId;
}

const mebibyte = 1024 ** 2;
const gibibyte = 1024 ** 3;

/**
 * Memory allowance per Run. OpenCode 1.18.32 peaked at 0.98 to 1.06 GiB of
 * anonymous memory while writing a 500-word essay on a 4 GB Cloud Computer
 * (Nov 25). The 1.5 GiB allowance still uses that measurement. OpenCode 2.4.5
 * and the other engines have yet to be measured on a Cloud Computer.
 */
export const runMemoryAllowanceBytes = 1536 * mebibyte;

/**
 * The memory the Runner runs under: its container's limit when it has one below the computer's
 * memory, the computer's otherwise. A Cloud Computer's Runner is limited well below its VM.
 */
export function runnerMemoryBytes(
  ...sample: [] | [constrained: number | undefined, total: number]
): number {
  // An explicit sample belongs to one machine. A missing limit in it
  // must not trigger a fresh read from the current process.
  const [constrained, total] =
    sample.length === 0 ? [process.constrainedMemory(), totalmem()] : sample;
  return constrained !== undefined && constrained > 0 && constrained < total ? constrained : total;
}

/**
 * The memory the Runner can still use, where `process.availableMemory()` reports it meaningfully:
 * on Linux (`MemAvailable` or container headroom) and Windows (`ullAvailPhys`). On macOS, Mach
 * free pages alone exclude reclaimable inactive/purgeable pages, so `RunnerRuntime` wires
 * `MachineFactsSampler.availableMemoryBytes()` (backed by `vm_stat`) instead.
 */
export function runnerAvailableMemoryBytes(
  currentPlatform: NodeJS.Platform = platform(),
): number | undefined {
  return currentPlatform === "linux" || currentPlatform === "win32"
    ? process.availableMemory()
    : undefined;
}

/**
 * How many idle engines a Runner keeps warm only so that their tasks go on faster. Each is a
 * resident provider process tree, so a small laptop keeps one or two rather than eight. One that
 * a program still runs beside is not counted, and neither are Runs: when memory runs low as a Run starts,
 * `relieveMemoryPressure` retires idle engines first.
 */
export function warmEngineIdleCap(totalMemoryBytes: number = runnerMemoryBytes()): number {
  return totalMemoryBytes <= 4 * gibibyte ? 1 : totalMemoryBytes <= 8 * gibibyte ? 2 : 8;
}

interface Idle {
  readonly engine: WarmEngine;
  remove(): void;
}

/**
 * The idle warm engines of one Runner, at most one per Thread. The Thread's
 * next Run takes its engine and keeps it when its key matches; its idle time
 * running out, room for a newer one, or whatever it depends on going away
 * retires it. The Host never knows: a Thread always comes back to the Runner
 * of its environment.
 */
export class WarmEnginePool {
  readonly #idle = new Map<ThreadId, Idle>();
  readonly #idleMs: number;
  readonly #maxIdle: number;
  readonly #availableMemory: () => number | undefined;
  readonly #pinned: (engine: WarmEngine) => boolean;
  readonly #retire: (engine: WarmEngine, reason: string) => Promise<void>;
  readonly #retiring = new Map<ThreadId, Promise<void>>();
  #closed = false;

  constructor(options: {
    /** The machine's available memory, or none where it cannot be read meaningfully. */
    readonly availableMemory?: () => number | undefined;
    readonly idleMs?: number;
    readonly maxIdle?: number;
    readonly pinned?: (engine: WarmEngine) => boolean;
    readonly retire: (engine: WarmEngine, reason: string) => Promise<void>;
  }) {
    this.#availableMemory = options.availableMemory ?? runnerAvailableMemoryBytes;
    this.#idleMs = options.idleMs ?? 15 * 60 * 1_000;
    this.#maxIdle = options.maxIdle ?? warmEngineIdleCap();
    this.#pinned = options.pinned ?? (() => false);
    this.#retire = options.retire;
  }

  idleScope(threadId: ThreadId): string | undefined {
    return this.#idle.get(threadId)?.engine.scope;
  }

  /** Whether an idle engine waits for the Thread's next Run. */
  has(threadId: ThreadId): boolean {
    return this.#idle.has(threadId);
  }

  /**
   * Hands the Thread's idle engine to its next Run, which serves itself with
   * it when the keys match and retires it otherwise. Nothing else retires it
   * once taken, and a retirement already under way finishes first: it removes
   * what the Thread's next Run is about to write again.
   */
  async take(threadId: ThreadId): Promise<WarmEngine | undefined> {
    // If nothing is retiring, take ownership before a drain can reclaim this session.
    while (this.#retiring.has(threadId)) await this.#retiring.get(threadId);
    const idle = this.#idle.get(threadId);
    idle?.remove();
    return idle?.engine;
  }

  /**
   * Keeps an engine the Run released, until its Thread's next Run or its idle time ends. While
   * other Runs are still running (`othersRunning`), the pressure rule of a starting Run applies
   * right after: an idle engine kept beside a Run that is about to peak gives its memory back
   * before the kernel ends that Run for it.
   */
  async put(
    engine: WarmEngine,
    options?: { readonly othersRunning?: boolean; readonly required?: number | undefined },
  ): Promise<void> {
    if (this.#closed) {
      await this.#retireTracked(engine, "Stopped because the Runner shut down.");
      return;
    }
    const previous = this.#idle.get(engine.threadId);
    if (previous) {
      previous.remove();
      await this.#retireTracked(
        previous.engine,
        "Stopped because the task switched engine sessions.",
      );
    }
    // A shared process waiting for exit must not wait out the idle timer. Only
    // the pool knows which conversations still have a program running.
    const draining = engine.session?.engineDraining;
    const expire = () => {
      if (this.#idle.get(engine.threadId) !== idle) return;
      idle.remove();
      void this.#retireTracked(
        engine,
        engine.session?.usable === false
          ? "Stopped because the engine became unavailable."
          : "Stopped because the engine was idle.",
      );
    };
    const onDrain = () => {
      if (!this.#pinned(engine)) expire();
    };
    const timer = setTimeout(() => {
      if (this.#pinned(engine) && engine.session.usable !== false) timer.refresh();
      else expire();
    }, this.#idleMs);
    timer.unref();
    const idle: Idle = {
      engine,
      remove: () => {
        this.#idle.delete(engine.threadId);
        clearTimeout(timer);
        draining?.removeEventListener("abort", onDrain);
      },
    };
    this.#idle.set(engine.threadId, idle);
    if (draining?.aborted) onDrain();
    else draining?.addEventListener("abort", onDrain, { once: true });
    while (this.#idle.size > this.#maxIdle) {
      const eligible = [...this.#idle.values()].filter((entry) => !this.#pinned(entry.engine));
      if (eligible.length <= this.#maxIdle) break;
      const oldest = eligible[0]!;
      oldest.remove();
      await this.#retireTracked(oldest.engine, "Stopped to make room for another engine.");
    }
    if (options?.othersRunning === true) await this.relieveMemoryPressure(options.required);
  }

  /**
   * Called as a Run starts, and as a Run's engine is kept while others run: while below the admission threshold, retires
   * idle engines oldest first, reading the memory again after each. An idle engine is the
   * cheapest memory to give back; the Run starts either way. `required` counts every running Run
   * in full, so a computer with many is always below it. That ends no program: one goes only
   * when there is no room for a single Run, and after every engine without one.
   */
  async relieveMemoryPressure(required = runMemoryAllowanceBytes): Promise<void> {
    while (this.#idle.size > 0) {
      const idle = [...this.#idle.values()];
      const unused = idle.find(({ engine }) => !this.#pinned(engine));
      const available = this.#availableMemory();
      const enough = unused ? required : Math.min(required, runMemoryAllowanceBytes);
      if (available === undefined || available >= enough) return;
      const oldest = unused ?? idle[0]!;
      await this.evict(
        (engine) => engine === oldest.engine,
        "Stopped to free memory on this computer.",
      );
    }
  }

  /** Retires every idle engine the predicate names: an account or a task. */
  async evict(
    predicate: (engine: WarmEngine) => boolean,
    reason = "Stopped because the engine configuration changed.",
  ): Promise<void> {
    const matching = [...this.#idle.values()].filter((idle) => predicate(idle.engine));
    for (const idle of matching) idle.remove();
    await Promise.allSettled(matching.map((idle) => this.#retireTracked(idle.engine, reason)));
  }

  /** Retires one Thread's engine, or waits for the retirement already under way. */
  async end(threadId: ThreadId): Promise<void> {
    await this.evict((engine) => engine.threadId === threadId);
    await this.#retiring.get(threadId);
  }

  /** Retires everything; nothing is kept after. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.evict(() => true, "Stopped because the Runner shut down.");
    await Promise.allSettled(this.#retiring.values());
  }

  get size(): number {
    return this.#idle.size;
  }

  /** Containment execution IDs of engines currently parked idle in this pool. */
  idleScopes(): readonly string[] {
    return [...this.#idle.values()].map(({ engine }) => engine.scope);
  }

  async #retireTracked(engine: WarmEngine, reason: string): Promise<void> {
    const retiring = this.#retire(engine, reason)
      .catch(() => undefined)
      .finally(() => {
        if (this.#retiring.get(engine.threadId) === retiring) {
          this.#retiring.delete(engine.threadId);
        }
      });
    this.#retiring.set(engine.threadId, retiring);
    await retiring;
  }
}

/**
 * Everything a warm engine was started with, as one key: a Run whose key
 * differs gets an engine of its own. Per-Run facts — its tokens, its history,
 * its machine notice — are not in it; the session is rebound with them.
 */
export function warmEngineKey(input: {
  readonly warmSelection?: HarnessCapabilities["warmSelection"];
  /** Where this Run's attachments are delivered, or null when they are not. */
  readonly attachmentDirectory: string | null;
  readonly baseEnvironment: Readonly<Record<string, string>>;
  readonly context: Extract<RunnerCommand, { readonly type: "run.execute" }>["context"];
  readonly instructions: string | null;
  /** What the engine's launch directory for other computers was written from. */
  readonly machineAccessLaunch: string;
  /** Which of the person's own MCP servers the engine started with, and signed in to which. */
  readonly mcpServersRevision: number;
  /** Which sign-in to its account the engine started with. It never changes login while it runs. */
  readonly signInRevision: number;
  readonly providerSessionReference: string | null;
  /** The skill catalog the engine was started with; an engine reads it at startup. */
  readonly skills: HarnessSkillPlan | undefined;
  readonly homeSkillsDigest: string;
  readonly pluginsDigest: string;
  readonly workspacePath: string;
  readonly writableRoots: readonly string[];
}): string {
  const { context } = input;
  return createHash("sha256")
    .update(
      JSON.stringify([
        context.threadId,
        context.requestedBy,
        context.harnessInstanceId,
        context.harness,
        context.providerSessionId,
        input.providerSessionReference,
        input.mcpServersRevision,
        input.signInRevision,
        context.providerSessionStateLayout,
        input.workspacePath,
        input.instructions,
        context.accessMode,
        input.writableRoots,
        // Names the Host's whole tool inventory, guide and skills.
        context.agentTools.toolsRevision,
        context.agentTools.instructions,
        context.agentTools.tools,
        context.agentTools.skills,
        context.taskPurpose,
        context.personalContext,
        input.warmSelection
          ? {
              providerId: context.modelSelection.providerId,
              modelId: input.warmSelection.model ? null : context.modelSelection.modelId,
              nativeModelId: input.warmSelection.model
                ? null
                : context.modelSelection.nativeModelId,
              options: Object.fromEntries(
                Object.entries(context.modelSelection.options).filter(
                  ([key]) => !input.warmSelection?.options.includes(key),
                ),
              ),
            }
          : context.modelSelection,
        [...context.plugins.versions].sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
        input.skills,
        input.homeSkillsDigest,
        context.plugins.skillPolicy ?? null,
        input.pluginsDigest,
        input.attachmentDirectory,
        input.baseEnvironment,
        input.machineAccessLaunch,
      ]),
    )
    .digest("base64url");
}
