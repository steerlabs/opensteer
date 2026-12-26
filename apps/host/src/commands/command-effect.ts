import { isRaisedBeforeEffect, OpensteerError, type CommandRequestOutcome } from "@opensteer/core";
import {
  beginCommandAttempt,
  settleCommandAttempt,
  type AttemptOutcome,
  type CommandAttemptBegin,
  type CommandAttemptInput,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  commandEffect,
  type CommandRow,
  type CommandType,
} from "@opensteer/protocol/command-table";
import { outsideProse } from "@opensteer/protocol/command-review";
import { HarnessInstallStateSchema, PluginCommandResultSchema } from "@opensteer/protocol";
import {
  BrowserSignInCopyResultSchema,
  BrowserSignInOutcomeSchema,
} from "@opensteer/protocol/browser-sources";
import { isRecord } from "@opensteer/shared/isRecord";
import type { Kysely } from "kysely";

const storageWords = {
  unknown: "Look at these before you copy them again, nobody knows how far they came",
  open: "Already open, site storage left alone",
  "may-ask-again": "May ask you to sign in again",
} as const;

/** One site nobody knows of leaves the copy unknown; the words then say of every site what is known. */
function signInCopyReceipt(output: ResultRecord): Receipt | undefined {
  const result = BrowserSignInCopyResultSchema.safeParse(output).data;
  if (!result) return undefined;
  const { copied, limitedAccess, skipped, storage = [] } = result;
  if (!storage.some(({ reason }) => reason === "unknown"))
    return {
      status: "done",
      result: {
        type: result.type,
        copied,
        ...(limitedAccess ? { limitedAccess } : {}),
        skipped,
        storage,
      },
    };
  const say = (words: string, sites: readonly { site: string }[]) =>
    sites.length ? ` ${words}: ${sites.map(({ site }) => site).join(", ")}.` : "";
  const message =
    `${copied} ${copied === 1 ? "site" : "sites"} copied.` +
    Object.entries(storageWords)
      .map(([why, words]) =>
        say(
          words,
          storage.filter(({ reason }) => reason === why),
        ),
      )
      .join("") +
    say("Not copied", skipped);
  return incomplete("unconfirmed", message.slice(0, 2_000));
}

/** Where a command's attempt is recorded and settled. */
export interface CommandAttempts {
  begin(
    input: CommandAttemptInput,
    readmit?: (transaction: Kysely<DatabaseSchema>) => Promise<void>,
  ): Promise<CommandAttemptBegin>;
  settle(id: string, state: "done" | "failed" | "unknown", outcome?: AttemptOutcome): Promise<void>;
}

export function commandAttempts(database: Kysely<DatabaseSchema>): CommandAttempts {
  return {
    begin: (input, readmit) => beginCommandAttempt(database, input, readmit),
    settle: (id, state, outcome) => settleCommandAttempt(database, id, state, outcome),
  };
}

export type CommandEffectOutcome<T> =
  | { readonly status: "done"; readonly output: T; readonly receipt?: DoneReceipt }
  /** The handler confirmed it did not take effect, or it refused before effect. */
  | { readonly status: "failed"; readonly error: unknown; readonly receipt?: FailedReceipt }
  /** It may have happened: never failed, never completed, never retried by the Home. */
  | {
      readonly status: "unknown";
      readonly error: unknown;
      readonly receipt?: IncompleteReceipt;
      /** What the handler did answer. An agent hears the receipt's words only. */
      readonly output?: T;
    };
export type CommandEffectStatus = CommandEffectOutcome<unknown>["status"];

type DoneReceipt = Extract<CommandRequestOutcome, { status: "done" }>;
type FailedReceipt = Extract<CommandRequestOutcome, { status: "failed" }> & {
  readonly code: OpensteerError["code"];
};

type UnknownReceipt = Extract<CommandRequestOutcome, { status: "unknown" }>;
type IncompleteReceipt = UnknownReceipt & {
  readonly progress: NonNullable<UnknownReceipt["progress"]>;
};

type Receipt = DoneReceipt | FailedReceipt | IncompleteReceipt;
type ResultRecord = Record<string, unknown> & { readonly type: string };

const terminalFailures = new WeakSet<OpensteerError>();

/** The exact destination supplied evidence that its requested effect failed. */
export function confirmedCommandFailure(error: OpensteerError): OpensteerError {
  terminalFailures.add(error);
  return error;
}

export function isConfirmedCommandFailure(error: unknown): error is OpensteerError {
  return error instanceof OpensteerError && terminalFailures.has(error);
}

function failed(
  message: string,
  result: NonNullable<FailedReceipt["result"]>,
  code: FailedReceipt["code"] = "conflict",
): FailedReceipt {
  return { status: "failed", code, message, result };
}

function incomplete(
  kind: IncompleteReceipt["progress"]["kind"],
  message: string,
): IncompleteReceipt {
  return { status: "unknown", progress: { kind, message } };
}

function chromeSignInReceipt({ type, outcome }: ResultRecord) {
  const answer = BrowserSignInOutcomeSchema.safeParse(outcome).data;
  // The delivery path throws on an uncertain cookie write. Omit the source name from the receipt.
  if (answer?.status !== "problem") return;
  return failed("The Chrome sign-in was not copied.", {
    type,
    outcome: { status: answer.status, problem: answer.problem },
  });
}

function tabCloseReceipt({ type, closed, failed: failures, groupClosed }: ResultRecord) {
  if (!Array.isArray(closed) || !Array.isArray(failures)) return;
  const closedCount = closed.length;
  const failedCount = failures.length;
  const groupRemains = type === "tab.group.close" && groupClosed === false;
  if (!failedCount && !groupRemains) return;
  const result = { type, closedCount, failedCount };
  if (!closedCount)
    return failed(
      groupRemains ? "The tab group stayed open." : "None of the requested tabs could be closed.",
      result,
    );
  const count = closedCount === 1 ? "1 tab closed." : `${closedCount} tabs closed.`;
  const remaining =
    failedCount === 0
      ? ""
      : failedCount === 1
        ? " 1 tab could not be closed."
        : ` ${failedCount} tabs could not be closed.`;
  return incomplete(
    "partial",
    `${count}${remaining}${groupRemains ? " The tab group stayed open." : ""}`,
  );
}

/**
 * The handler's explicit evidence. Arbitrary outputs may hold secrets, and a resource's nested
 * status is not necessarily evidence about the command. The schema coverage test checks this table.
 */
export const commandResultReceipts: Partial<
  Record<
    CommandType,
    | ((output: ResultRecord) => Receipt | undefined)
    | {
        readonly capture: (output: ResultRecord) => Receipt | undefined;
        readonly replay: (result: unknown) => ResultRecord | undefined;
      }
  >
> = {
  "harness.install": ({ type, install }) => {
    const state = HarnessInstallStateSchema.safeParse(install).data;
    // An accepted start is a real outcome. Never copy manual commands or
    // diagnostic text from the computer into the receipt.
    if (state?.status === "installing")
      return { status: "done", result: { type, install: { status: state.status } } };
    return undefined;
  },
  "access.set": ({ type, outcome }) =>
    outcome === "conflict"
      ? failed("The access rule changed before this command ran.", { type, outcome })
      : undefined,
  "browser.session.sign-in": chromeSignInReceipt,
  "browser.sign-in.copy": {
    capture: signInCopyReceipt,
    replay: (output) => BrowserSignInCopyResultSchema.safeParse(output).data,
  },
  "browser.sign-in.respond": chromeSignInReceipt,
  "browser.password-sign-in.respond": ({ type, status }) => {
    switch (status) {
      case "declined":
        return failed("The sign-in was declined.", { type, status });
      case "pending":
        return incomplete(
          "pending",
          "The sign-in Request is still pending. Check it before trying again.",
        );
      case "cancelled":
      case "withdrawn":
        return incomplete(
          "unconfirmed",
          `The sign-in Request was ${status}. Check whether the sign-in took effect.`,
        );
      // Fulfilled is the only status that confirms completion.
      default:
        return undefined;
    }
  },
  "tab.close": tabCloseReceipt,
  "tab.group.close": tabCloseReceipt,
  "thread.stop.recheck": {
    capture: ({ type, proven }) =>
      typeof proven === "boolean" ? { status: "done", result: { type, proven } } : undefined,
    replay: (output) =>
      output &&
      typeof output === "object" &&
      "type" in output &&
      output.type === "thread.stop.recheck" &&
      "proven" in output &&
      typeof output.proven === "boolean"
        ? { type: output.type, proven: output.proven }
        : undefined,
  },
  "plugins.server.install": {
    capture: (output) => {
      const result = PluginCommandResultSchema.safeParse(output).data;
      return result?.type === "plugins.server.install" ? { status: "done", result } : undefined;
    },
    replay: (output) => {
      const result = PluginCommandResultSchema.safeParse(output).data;
      return result?.type === "plugins.server.install" ? result : undefined;
    },
  },
  "plugins.install": (output) => {
    const command = PluginCommandResultSchema.safeParse(output).data;
    if (command?.type !== "plugins.install") return undefined;
    const { type, result } = command;
    if (result.status === "build-error") {
      const message =
        outsideProse(result.message).toWellFormed() || "No build diagnostic was available.";
      return failed(
        `The plugin did not build: ${message}`.slice(0, 2_000).toWellFormed(),
        { type, result: { status: result.status, message } },
        "bad_request",
      );
    }
    const { status, pluginId } = result;
    // These are import diagnostics about omitted operations, with no account credentials.
    const warnings = result.warnings
      ?.slice(0, 16)
      .map((warning) => outsideProse(warning).slice(0, 200).toWellFormed());
    return {
      status: "done",
      result: { type, result: { status, pluginId, ...(warnings ? { warnings } : {}) } },
    };
  },
};

function commandReceiptPolicy(type: string) {
  return Object.hasOwn(commandResultReceipts, type)
    ? commandResultReceipts[type as CommandType]
    : undefined;
}

/**
 * The one way a command acts, whoever asked and whether it runs now or after the person approved
 * it (G4). One with an effect outside the database is recorded first, in the same transaction as
 * its last admission (G3, `readmit`), and in the asking connection's Disconnect set; then it acts;
 * then it settles. A failed command has either the handler's explicit evidence, a refusal raised
 * before the effect, or the Home's refusal in a database-only command's transaction. A refusal
 * at the last admission records nothing and is thrown as it is. The same key again (K1) is
 * unknown without acting while its attempt runs or once it may have happened; done, the handler's
 * own lookup replays it.
 */
/**
 * Runs one piece of work later, once, its failure handled by the work itself: a timer in the
 * Home, a hand the test turns, so no test races the clock.
 */
export type LaterWork = (work: () => Promise<unknown>) => void;

/** A Home's own later: once, after `ms`, never holding the process open. */
export function laterBy(ms: number): LaterWork {
  return (work) => {
    const timer = setTimeout(() => void work(), ms);
    timer.unref?.();
  };
}

export async function runCommandEffect<T>(input: {
  readonly row: CommandRow;
  /** Record the attempt under the last admission even for a database-only effect. */
  readonly record?: boolean;
  readonly attempts: CommandAttempts | undefined;
  readonly attempt: CommandAttemptInput;
  readonly readmit?: ((transaction: Kysely<DatabaseSchema>) => Promise<void>) | undefined;
  readonly act: (replaying: boolean) => Promise<T>;
  /** The effect's known status, even if writing the attempt's receipt is still in progress. */
  readonly onStatus?: (status: CommandEffectStatus) => void;
  /** Runs a lost attempt receipt's one later write (default: after 30 seconds). */
  readonly later?: LaterWork;
}): Promise<CommandEffectOutcome<T>> {
  const outside = commandEffect(input.row) === "outside";
  const begun =
    (outside || input.record) && input.attempts
      ? await input.attempts.begin(input.attempt, input.readmit).catch((error: unknown) => {
          input.onStatus?.("failed");
          throw error;
        })
      : null;
  // One key, one attempt (K1): one that is running or may have happened is not sent again.
  if (begun?.kind === "prior" && begun.state !== "done")
    return { status: "unknown", error: new Error(`An attempt with this key is ${begun.state}`) };
  const policy = commandReceiptPolicy(input.attempt.type);
  if (begun?.kind === "prior" && policy && typeof policy !== "function") {
    const receipt = begun.outcome;
    const result = receipt?.status === "done" ? policy.replay(receipt.result) : undefined;
    if (receipt?.status === "done" && result?.type === input.attempt.type) {
      input.onStatus?.("done");
      return { status: "done", output: result as T, receipt };
    }
    return {
      status: "unknown",
      error: new Error("The original command result was not recorded."),
    };
  }
  // One that is done is replayed by the handler's own lookup, with no second attempt.
  const id = begun?.kind === "begun" ? begun.id : null;
  // The attempt's receipt of what is already known: if it cannot be written, the caller is still
  // told what happened (rule 4), never an error for an effect that ran. Until it is written the
  // attempt reads as "may have happened" to anything that asks it, so nothing runs twice; it is
  // written once more a little later, so the row reaches its known outcome without a restart
  // (and a Disconnect waiting on it is not held until then). If that one later write fails too,
  // the row stays `running` until the Home's startup recovery settles it `unknown`: still true to
  // rule 4 (it may have happened, and nothing runs it again), and to rule 3 (a Disconnect waiting
  // on it shows no end until there is evidence). No retry loop.
  const settle = async (state: CommandEffectStatus, receipt?: Receipt, evidence?: unknown) => {
    input.onStatus?.(state);
    if (!id || !input.attempts) return;
    const attempts = input.attempts;
    const copy = input.attempt.copy;
    // Keep the person's refusal code or validated partial result, never a thrown message.
    const reason =
      evidence instanceof OpensteerError ? (evidence.reason ?? evidence.code) : undefined;
    const outcome: AttemptOutcome | undefined = copy
      ? {
          ...(receipt ??
            (state === "failed"
              ? failed("Couldn’t copy sign-ins.", { type: input.attempt.type })
              : { status: state })),
          copy: {
            ...copy,
            ...(reason ? { reason: reason.slice(0, 100) } : {}),
            ...(state === "unknown"
              ? { partial: BrowserSignInCopyResultSchema.safeParse(evidence).data }
              : {}),
          },
        }
      : receipt;
    const warn = (error: unknown) =>
      console.warn("A command's attempt receipt could not be written", {
        type: input.attempt.type,
        state,
        error: error instanceof Error ? error.message : String(error),
      });
    try {
      await attempts.settle(id, state, outcome);
    } catch (error) {
      warn(error);
      (input.later ?? laterBy(30_000))(() => attempts.settle(id, state, outcome).catch(warn));
    }
  };
  let output: T;
  try {
    output = await input.act(begun?.kind === "prior");
  } catch (error) {
    if (isConfirmedCommandFailure(error)) {
      const receipt = failed(
        error.message.slice(0, 2_000).toWellFormed(),
        { type: input.attempt.type },
        error.code,
      );
      await settle("failed", receipt, error);
      return { status: "failed", error, receipt };
    }
    const rejected = isRaisedBeforeEffect(error) || (!outside && error instanceof OpensteerError);
    await settle(rejected ? "failed" : "unknown", undefined, error);
    return rejected ? { status: "failed", error } : { status: "unknown", error };
  }
  const type = input.attempt.type;
  const capture = typeof policy === "function" ? policy : policy?.capture;
  const receipt =
    isRecord(output) && output.type === type ? capture?.({ ...output, type }) : undefined;
  if (receipt?.status === "failed") {
    await settle("failed", receipt);
    return {
      status: "failed",
      error: new OpensteerError({ code: receipt.code, message: receipt.message }),
      receipt,
    };
  }
  if (receipt?.status === "unknown") {
    await settle("unknown", receipt, output);
    return { status: "unknown", receipt, error: new Error(receipt.progress.message), output };
  }
  await settle("done", receipt);
  return { status: "done", output, ...(receipt ? { receipt } : {}) };
}
