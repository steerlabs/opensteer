import type { PersonalRemoteAdministrationOperation } from "@opensteer/protocol";
import type {
  DesktopPersonalAccountLinkStatus,
  DesktopPersonalRemoteAccessPhase,
} from "@opensteer/protocol/desktop";
import { RemoteAccessHelperUnavailableError } from "../releases/cloudflared-release.js";
import { PersonalHostRefusalError } from "../supervisor/personal-host-control.js";
import type { PersonalHostRuntimeRecord } from "../supervisor/personal-host-runtime.js";
import type { DesktopSupervisor } from "./desktop-supervisor.js";

/**
 * What a person reads when a change fails: the Host's own refusal, or one plain
 * sentence. Anything else may carry a path, a URL or a credential, so it goes
 * only to the caller's redacting log.
 */
export function remoteAccessFailureDetail(error: unknown): string {
  // A missing or damaged tunnel helper may surface wrapped in the change that needed it.
  for (let cause: unknown = error, depth = 0; cause && depth < 5; depth += 1) {
    if (cause instanceof RemoteAccessHelperUnavailableError) return cause.message;
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return error instanceof PersonalHostRefusalError
    ? error.message
    : "Something went wrong. Try again.";
}

/** Progress a person can read while the change runs. */
export function remoteAccessProgressDetail(phase: DesktopPersonalRemoteAccessPhase): string | null {
  switch (phase) {
    case "linking-account":
      return "Adding this computer to your account…";
    case "provisioning":
      return "Setting up the connection…";
    case "revoking":
      return "Disconnecting…";
    default:
      return null;
  }
}

export function accountLinkProgressDetail(status: DesktopPersonalAccountLinkStatus): string | null {
  if (status.status === "unlinking") return "Signing this computer out of your account…";
  if (status.status === "activating") return "Adding this computer to your account…";
  return null;
}
interface OperationResult {
  readonly operationId: string;
  readonly state: "succeeded" | "failed";
  readonly detail: string | null;
}

/** Executes durable Host intent independently of the device that requested it. */
export class DesktopRemoteAdministrationExecutor {
  readonly #supervisor: DesktopSupervisor;
  readonly #unsubscribe: () => void;
  readonly #execute: (
    operation: PersonalRemoteAdministrationOperation,
    home: PersonalHostRuntimeRecord,
    progress: (detail: string) => void,
  ) => Promise<void>;
  readonly #report: (error: unknown) => void;
  #stopped = false;
  #running: string | null = null;
  /** What waits, with the Home that asked for it. */
  #queued: {
    readonly home: PersonalHostRuntimeRecord;
    readonly operation: PersonalRemoteAdministrationOperation;
  } | null = null;
  #result: OperationResult | null = null;
  /** Who waits for an operation this executor will carry out, by its id. */
  readonly #waiting = new Map<string, Set<(result: OperationResult) => void>>();

  constructor(options: {
    supervisor: DesktopSupervisor;
    execute: (
      operation: PersonalRemoteAdministrationOperation,
      home: PersonalHostRuntimeRecord,
      progress: (detail: string) => void,
    ) => Promise<void>;
    /** Receives the raw failure; it must redact before writing anywhere. */
    report?: (error: unknown) => void;
  }) {
    this.#supervisor = options.supervisor;
    this.#execute = options.execute;
    this.#report = options.report ?? (() => {});
    this.#unsubscribe = options.supervisor.subscribe((message, home) => {
      if (message.type !== "remote-access.operation") return;
      const operation = message.operation;
      if (this.#result?.operationId === operation.id) {
        this.#send(this.#result);
        return;
      }
      if (this.#running === operation.id) return;
      this.#queued = { home, operation };
      void this.#drain();
    });
  }
  stop(): void {
    this.#stopped = true;
    this.#unsubscribe();
  }

  /**
   * Resolves with how the operation `operationId` ended once this executor has carried it out,
   * or rejects after `timeoutMs` (the Host may not have handed it over yet, or this app's
   * supervisor may be away). Waiting changes nothing about the operation itself.
   */
  settled(operationId: string, timeoutMs: number): Promise<OperationResult> {
    if (this.#result?.operationId === operationId) return Promise.resolve(this.#result);
    return new Promise((resolve, reject) => {
      const waiters = this.#waiting.get(operationId) ?? new Set();
      this.#waiting.set(operationId, waiters);
      const done = (result: OperationResult) => {
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        waiters.delete(done);
        if (waiters.size === 0) this.#waiting.delete(operationId);
        reject(new Error("The change was not carried out in time."));
      }, timeoutMs);
      timer.unref?.();
      waiters.add(done);
    });
  }
  #send(progress: {
    operationId: string;
    state: "running" | "succeeded" | "failed";
    detail: string | null;
  }): void {
    void this.#supervisor
      .acknowledge({ type: "remote-access.progress", messageId: crypto.randomUUID(), progress })
      .catch(() => {});
  }

  async #drain(): Promise<void> {
    if (this.#running || this.#stopped || !this.#queued) return;
    const { home, operation } = this.#queued;
    this.#queued = null;
    this.#running = operation.id;
    try {
      this.#send({
        operationId: operation.id,
        state: "running",
        detail: "Applying the change…",
      });
      await this.#execute(operation, home, (detail) =>
        this.#send({ operationId: operation.id, state: "running", detail }),
      );
      this.#result = { operationId: operation.id, state: "succeeded", detail: null };
    } catch (error) {
      this.#report(error);
      this.#result = {
        operationId: operation.id,
        state: "failed",
        detail: remoteAccessFailureDetail(error),
      };
    } finally {
      this.#running = null;
      if (this.#result) {
        this.#send(this.#result);
        const result = this.#result;
        const waiters = this.#waiting.get(result.operationId);
        this.#waiting.delete(result.operationId);
        for (const resolve of waiters ?? []) resolve(result);
      }
      void this.#drain();
    }
  }
}
