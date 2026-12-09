/**
 * `ctx.opensteer`: a plugin's code calls its own tools and the Home it runs on. The Home decides
 * what each call may do; the app only names a tool and its input.
 */
import { Effect, Schema } from "effect";
import { JsonValue } from "./schema.ts";

const ToolName = Schema.NonEmptyString.check(Schema.isMaxLength(200));
/** An author's key for one Home call: the same key returns the same receipt. */
export const OpensteerIdempotencyKey = Schema.NonEmptyString.check(Schema.isMaxLength(200));

/** One request from app code. It names no plugin, invocation or caller: the host stamps those. */
export const OpensteerCommand = Schema.Union([
  /** A tool this plugin declares, its server part's included, under the invocation's own authority. */
  Schema.Struct({
    method: Schema.Literal("tools.call"),
    name: ToolName,
    input: Schema.optionalKey(JsonValue),
  }),
  /** The Home tools this plugin's own connection is offered. */
  Schema.Struct({ method: Schema.Literal("home.tools.list") }),
  /** One Home tool, called as this plugin's own connection. */
  Schema.Struct({
    method: Schema.Literal("home.tools.call"),
    name: ToolName,
    input: Schema.optionalKey(JsonValue),
    idempotencyKey: Schema.optionalKey(OpensteerIdempotencyKey),
  }),
  /** This plugin's data changed: whatever shows it reads again. */
  Schema.Struct({ method: Schema.Literal("changed") }),
]);
export type OpensteerCommand = typeof OpensteerCommand.Type;

/**
 * What a call of this plugin's own tool answers, a read and a write alike: `completed` with the
 * tool's value; `refused` (with its code) or `failed` with the reason; `unknown` when it may have
 * taken effect (nothing retries it; read before acting again); `pending` while it runs or waits
 * for the person (call again with the same key for its outcome). A server tool's value is its
 * structuredContent, or its content when it has none.
 */
export type OpensteerToolResult =
  | { readonly status: "completed"; readonly value: unknown }
  | { readonly status: "refused"; readonly code: string; readonly reason: string }
  | { readonly status: "failed" | "unknown" | "pending"; readonly reason: string };

/**
 * A refused or failed `ctx.opensteer` call. `code` is the Home's: `not_found` (no such tool, or
 * none this plugin may use), `outcome_unknown` (the call may have happened; nothing retries it, and
 * calling again with the same `idempotencyKey` returns its receipt), `unavailable` (this invocation
 * cannot reach the Home), and the Home's other tool codes. `message` is written for the reader.
 */
export class OpensteerCallFailed extends Schema.TaggedError<OpensteerCallFailed>()(
  "OpensteerCallFailed",
  {
    code: Schema.NonEmptyString.check(Schema.isMaxLength(100)),
    message: Schema.String.check(Schema.isMaxLength(4000)),
    retryable: Schema.optionalKey(Schema.Boolean),
  },
) {}

/** The reply a host sends back for one command. */
export const OpensteerReply = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: JsonValue }),
  Schema.Struct({ ok: Schema.Literal(false), error: OpensteerCallFailed }),
]);
export type OpensteerReply = typeof OpensteerReply.Type;

/** The capability a host supplies to one invocation; absent where nothing can reach the Home. */
export interface OpensteerHostControls {
  readonly request: (command: OpensteerCommand) => Effect.Effect<JsonValue, OpensteerCallFailed>;
}

/** A Home tool as this plugin's connection is offered it. */
export interface OpensteerHomeTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: Readonly<Record<string, unknown>>;
}

/**
 * What app code sees as `ctx.opensteer`, in tool, schedule and webhook handlers and in workflow
 * operations a step runs (`step.runQuery`, `step.runMutation`). A rejected call rejects with
 * `OpensteerCallFailed`.
 */
export interface OpensteerContext {
  readonly tools: {
    /**
     * Calls a tool this plugin declares, its server part's tools included, with the authority this
     * invocation already runs under, never more. Needs no connection. Answers as the owner's
     * `plugins.call` does: the tool's value, or why it did not complete.
     */
    readonly call: (name: string, input?: unknown) => Promise<OpensteerToolResult>;
  };
  readonly home: {
    readonly tools: {
      /** The Home tools this plugin's connection is offered; empty without a connection. */
      readonly list: () => Promise<readonly OpensteerHomeTool[]>;
      /**
       * Calls a Home tool (`opensteer_task_create`, `browser_use`, `opensteer_command`, …) as this
       * plugin's own connection: the same tools, schemas and results a connected agent gets. A mode
       * that asks returns the ordinary `pending` receipt; read the outcome in a later invocation.
       * Without a connection it fails `not_found`, like an unknown tool.
       */
      readonly call: (
        name: string,
        input?: unknown,
        options?: { readonly idempotencyKey?: string },
      ) => Promise<unknown>;
    };
  };
  /** Tells whatever shows this plugin's data to read it again. Needs no connection. */
  readonly changed: () => Promise<void>;
}
