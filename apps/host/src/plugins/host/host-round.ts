import { createHash, randomUUID } from "node:crypto";
import type { AesGcmSecretVault } from "@opensteer/access";
import { OpensteerError, requestTextMaxLength } from "@opensteer/core";
import type { PluginExecutionRecord, PluginHostCall } from "@opensteer/database";
import { validateJsonSchema } from "@opensteer/shared/jsonSchemaValidation";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { z } from "zod";
import type { AgentCaller } from "../../mcp/agent-caller.js";
import {
  interactionBytes,
  jsonBytes,
  type PluginExecution,
  type PluginJson,
  type PluginExecutionTarget,
} from "../engine-protocol.js";
import type { PluginDirectScope } from "../plugin-authority.js";
import { changed, hostVersion, type HostPlugin, type HostTool } from "./host-tools.js";

const form = z.object({
  method: z.literal("elicitation/create"),
  params: z.object({
    mode: z.literal("form"),
    message: z.string().min(1).max(requestTextMaxLength),
    requestedSchema: z
      .object({ type: z.literal("object"), properties: z.record(z.string(), z.json()) })
      .catchall(z.json()),
  }),
});
const inputRequired = z.object({
  resultType: z.literal("input_required"),
  requestState: z.string().min(1),
  inputRequests: z.record(z.string().min(1), form),
});

export function questions(result: unknown) {
  if (jsonBytes(result) > interactionBytes)
    throw new Error("Plugin interaction is too large to present exactly in Needs you.");
  const parsed = inputRequired.safeParse(result);
  if (!parsed.success || !Object.keys(parsed.data.inputRequests).length)
    throw new Error("Only MCP form questions are supported for this plugin.");
  return parsed.data;
}

type FormAnswer = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, PluginJson> | undefined;
};
export interface Outcome {
  path: string;
  ok: boolean;
  value?: PluginJson;
  mcp?: Record<string, PluginJson>;
  error?: { message: string; code?: string; next?: string };
}

export interface Slot {
  path: string;
  input: string;
  target?: PluginExecutionTarget;
  name: string;
  revision?: string | undefined;
  review: boolean;
  approval?: string;
  pending?: ReturnType<typeof questions>;
  answers: Record<string, FormAnswer>;
  outcome?: Outcome;
}
export interface Round {
  slots: Slot[];
  batch: boolean;
  program: boolean;
  remainingMs: number;
  expiresAt?: number;
  wait?: { index: number; key?: string; expiresAt: number; id: string };
}

export function slot(path: string, input: PluginJson, tool: HostTool | undefined): Slot {
  const base = {
    path,
    input: canonicalJson(input),
    name: tool?.tool.name ?? path,
    answers: {},
    review: false,
  };
  const blocked = tool?.blocked;
  if (!tool || blocked)
    return {
      ...base,
      outcome: { path, ok: false, error: blocked ?? { message: "Unknown plugin tool." } },
    };
  return {
    ...base,
    revision: tool.revision,
    review: !tool.readOnly,
    target: {
      plugin: tool.app.id,
      version: hostVersion(tool.app),
      write: !tool.readOnly,
      accountSelection: tool.selection,
    },
  };
}

export const slotDigest = (s: Slot) => createHash("sha256").update(s.input).digest("hex");

export function publicRound(app: HostPlugin, round: Round, number: number): PluginHostCall {
  const plugins = [...new Set(round.slots.flatMap((s) => (s.target ? [s.target.plugin] : [])))];
  const record = {
    plugin: app.id,
    build: app.host.build,
    version: app.version,
    plugins,
    program: round.program,
    calls: round.slots.map((s) => ({
      tool: s.name,
      readOnly: !s.target?.write,
      inputDigest: slotDigest(s),
      plugin: s.target?.plugin ?? app.id,
    })),
    sentAt: null,
    round: number,
    pending: null,
    answers: {},
  };
  return record;
}

export function touches(call: PluginHostCall | null, plugin: string) {
  return (
    call?.plugin === plugin ||
    Boolean(
      call && "plugins" in call && Array.isArray(call.plugins) && call.plugins.includes(plugin),
    )
  );
}

export type HostReply = PluginExecution & { wait?: PluginHostCall };

export function interaction(
  row: PluginExecutionRecord,
  round: Round,
  index: number,
  ttl: number,
  key?: string,
) {
  const slot = round.slots[index]!;
  const target = slot.target!;
  const expiresAt = Date.now() + ttl;
  round.expiresAt = expiresAt;
  const id = randomUUID();
  round.wait = { index, expiresAt, id, ...(key ? { key } : {}) };
  const detail: NonNullable<PluginExecution["interaction"]> = {
    requestId: id,
    expiresAt,
    status: key ? "input-required" : "approval-required",
    invocation: {
      app: target.plugin,
      version: target.version,
      tool: slot.name,
      input: JSON.parse(slot.input),
    },
    elicitation: key ? slot.pending!.inputRequests[key]!.params : {},
  };
  if (jsonBytes(detail) > interactionBytes)
    throw new Error("Plugin interaction is too large to present exactly in Needs you.");
  return { id: row.id, caller: row.caller, state: "waiting" as const, interaction: detail };
}

export function recordAnswer(row: PluginExecutionRecord, round: Round, response: FormAnswer) {
  const wait = round.wait;
  if (!wait || wait.id !== row.interactionId || !row.requestId || wait.expiresAt <= Date.now())
    throw changed();
  const slot = round.slots[wait.index]!;
  if (jsonBytes(response) > interactionBytes)
    throw new OpensteerError({ code: "bad_request", message: "The plugin answer is too large." });
  if (response.action !== "accept") {
    slot.outcome = {
      path: slot.path,
      ok: false,
      error: { code: "declined_by_person", message: "The person declined this call." },
    };
  } else if (wait.key) {
    const schema = slot.pending!.inputRequests[wait.key]!.params.requestedSchema;
    const [issue] = validateJsonSchema(schema, response.content ?? {});
    if (issue)
      throw new OpensteerError({
        code: "bad_request",
        message: `Invalid answer. ${issue.path} ${issue.message}.`,
      });
    slot.answers = { ...slot.answers, [wait.key]: response };
  } else {
    slot.approval = row.requestId;
    slot.review = false;
  }
  delete round.wait;
}

type SavedDirect = Pick<PluginDirectScope, "plugin" | "write" | "version" | "program"> & {
  operation: Pick<
    PluginDirectScope["operation"],
    | "bindingId"
    | "connectionId"
    | "mode"
    | "grantRevision"
    | "generation"
    | "operationId"
    | "requestId"
    | "ownerUserId"
  >;
};

/** PostgreSQL jsonb may reorder properties. Preserve the exact argument bytes
 * that the plugin signed, and keep form state and answers out of public receipts. */
export class HostWaits {
  readonly #vault: Pick<AesGcmSecretVault, "seal" | "open">;
  constructor(vault: Pick<AesGcmSecretVault, "seal" | "open">) {
    this.#vault = vault;
  }
  #context(row: PluginExecutionRecord, record: PluginHostCall) {
    return {
      scope: `user:${row.ownerUserId}`,
      purpose: "plugin-wait",
      recordId: row.id,
      binding: canonicalJson([row.caller, row.mode, record]),
    };
  }
  async save(
    row: PluginExecutionRecord,
    record: PluginHostCall,
    round: Round,
    caller: AgentCaller,
    direct?: PluginDirectScope,
  ): Promise<PluginHostCall> {
    const operation = direct?.operation;
    const scope =
      operation && direct
        ? {
            plugin: direct.plugin,
            version: direct.version,
            write: direct.write,
            program: direct.program,
            operation: {
              bindingId: operation.bindingId,
              connectionId: operation.connectionId,
              mode: operation.mode,
              grantRevision: operation.grantRevision,
              generation: operation.generation,
              operationId: operation.operationId,
              requestId: operation.requestId,
              ownerUserId: operation.ownerUserId,
            },
          }
        : undefined;
    const sealed = await this.#vault.seal(
      { value: JSON.stringify({ round, caller, direct: scope }) },
      this.#context(row, record),
    );
    const wait = { ...record, sealed: sealed.envelope.toString("base64") };
    return wait;
  }
  async open(row: PluginExecutionRecord) {
    if (!row.hostCall || !("sealed" in row.hostCall) || typeof row.hostCall.sealed !== "string")
      throw changed();
    const { sealed, ...record } = row.hostCall;
    const payload = await this.#vault
      .open(Buffer.from(sealed, "base64"), this.#context(row, record))
      .catch(() => {
        throw changed();
      });
    const value = JSON.parse(payload.value!) as {
      round: Round;
      caller: AgentCaller;
      direct?: SavedDirect;
    };
    return { ...value, record };
  }
}
