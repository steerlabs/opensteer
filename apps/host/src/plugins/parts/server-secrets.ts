import { createCredentialResponseRedactor, type AesGcmSecretVault } from "@opensteer/access/host";
import {
  hiddenTarget,
  OpensteerError,
  refused,
  type DeviceId,
  type RunId,
  type UserId,
} from "@opensteer/core";
import {
  admitPluginServerCommand,
  commandNotFoundMessage,
  type PluginServerStore,
} from "@opensteer/database";
import {
  LocalMcpSecretValueSchema,
  localMcpLaunchSecrets,
  type LocalMcpSecret,
} from "@opensteer/integration-core/local-mcp";
import {
  ElicitRequestSchema,
  type ElicitRequest,
  type ElicitResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ToolCaller } from "../../agents/tool-caller.js";
import { serverInstallation } from "../server-provider.js";
import type { ServerCommandContext, ServerGeneration } from "./server-part.js";

export class ServerSecrets {
  readonly #store: PluginServerStore;
  readonly #vault: Pick<AesGcmSecretVault, "open" | "seal">;
  readonly #refresh: (input: ServerCommandContext & { pluginId: string }) => Promise<void>;

  constructor(
    store: PluginServerStore,
    vault: Pick<AesGcmSecretVault, "open" | "seal">,
    refresh: (input: ServerCommandContext & { pluginId: string }) => Promise<void>,
  ) {
    this.#store = store;
    this.#vault = vault;
    this.#refresh = refresh;
  }

  async list(owner: UserId, pluginId: string, deviceId?: DeviceId) {
    const placement = serverInstallation(
      await this.#store.installations(owner, pluginId),
      deviceId,
    );
    if (!placement?.descriptor) throw hiddenTarget(commandNotFoundMessage, "not_found");
    if (placement.descriptor.kind !== "launch") return [];
    const id = placement.descriptor.transportId ?? pluginId;
    const sealed = await this.#store.readSecrets(
      owner,
      placement.installationId,
      placement.computerId,
      id,
    );
    const values = sealed ? await this.#open(id, sealed) : {};
    return localMcpLaunchSecrets(placement.descriptor.launch).map((field) => ({
      ...field,
      stored: Object.hasOwn(values, field.name),
    }));
  }

  async set(
    input: ServerCommandContext & {
      readonly pluginId: string;
      readonly secrets: Readonly<Record<string, string>>;
    },
  ): Promise<void> {
    const { owner, pluginId, secrets } = input;
    const placement = await this.#store.get(owner, input.installationId ?? pluginId);
    if (!placement?.descriptor || placement.retired || placement.pluginId !== pluginId)
      throw hiddenTarget(commandNotFoundMessage, "not_found");
    const transportId = placement.descriptor.transportId ?? pluginId;
    const fields =
      placement.descriptor.kind === "launch"
        ? localMcpLaunchSecrets(placement.descriptor.launch)
        : [];
    for (const [name, value] of Object.entries(secrets)) {
      const field = fields.find((field) => field.name === name);
      if (!field) throw refused("bad_request", `This server doesn't ask for ${name}.`);
      const parsed = LocalMcpSecretValueSchema.safeParse(value);
      if (!parsed.success)
        throw refused(
          "bad_request",
          `${field.title}: ${parsed.error.issues[0]?.message ?? "Invalid value"}`,
        );
    }
    await this.#store.writeSecrets({
      ownerId: owner,
      pluginId,
      installationId: placement.installationId,
      transportId,
      computerId: placement.computerId,
      generation: placement.generation,
      admit: async (tx) => {
        input.signal?.throwIfAborted();
        await input.readmit?.(tx);
        if (input.authority)
          await admitPluginServerCommand(tx, owner, input.authority.subject, input.command);
      },
      update: async (current) => {
        if (!fields.length) return null;
        const stored = current ? await this.#open(transportId, current) : {};
        return (
          await this.#vault.seal(
            declaredValues(fields, { ...stored, ...secrets }),
            context(transportId),
          )
        ).envelope;
      },
    });
    await this.#refresh(input);
  }

  async values(server: ServerGeneration): Promise<Readonly<Record<string, string>>> {
    if (server.descriptor.kind !== "launch") return {};
    const fields = localMcpLaunchSecrets(server.descriptor.launch);
    if (fields.length === 0) return {};
    const id = server.descriptor.transportId ?? server.pluginId;
    const sealed = await this.#store.readSecrets(
      server.owner,
      server.installationId,
      server.runnerId,
      id,
    );
    return declaredValues(fields, sealed ? await this.#open(id, sealed) : {});
  }

  #open(id: string, sealed: Buffer): Promise<Readonly<Record<string, string>>> {
    return this.#vault.open(sealed, context(id));
  }
}

function context(recordId: string) {
  return { purpose: "local-mcp-server-secrets", recordId, scope: "integration-server" };
}

function declaredValues(
  fields: readonly LocalMcpSecret[],
  values: Readonly<Record<string, string>>,
) {
  return Object.fromEntries(
    fields.map(({ name, title }) => {
      if (!Object.hasOwn(values, name))
        throw new OpensteerError({
          code: "conflict",
          reason: "server-secret-required",
          message: `Enter ${title} in Settings, Plugins.`,
        });
      return [name, values[name]!];
    }),
  );
}

type InputCaller = Pick<ToolCaller, "run" | "elicit">;
type FormParams = Exclude<ElicitRequest["params"], { mode: "url" }>;

/** How long a tool call may take, and how long one that asked the person something may. */
export const serverCallTimeoutMs = 60_000;
export const serverInputTimeoutMs = 180_000;

export class InputCall {
  readonly #ending = new AbortController();
  readonly #started = Date.now();
  readonly pending = new Set<Promise<ElicitResult>>();
  readonly signal: AbortSignal;
  #timer: ReturnType<typeof setTimeout>;

  readonly caller: InputCaller;
  readonly secrets: string[];

  constructor(caller: InputCaller, secrets: string[], signal: AbortSignal) {
    this.caller = caller;
    this.secrets = secrets;
    this.signal = AbortSignal.any([signal, this.#ending.signal]);
    this.#timer = setTimeout(() => this.abort(), serverCallTimeoutMs);
    this.#timer.unref();
  }

  extend(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(
      () => this.abort(),
      Math.max(0, this.#started + serverInputTimeoutMs - Date.now()),
    );
    this.#timer.unref();
  }

  redactor() {
    return createCredentialResponseRedactor(this.secrets);
  }

  abort() {
    this.#ending.abort();
  }

  async close() {
    clearTimeout(this.#timer);
    this.abort();
    await Promise.all(this.pending);
  }
}

/** An elicitation belongs to the one tool call currently using this MCP session. */
export class ServerInput {
  readonly #secrets = new WeakMap<Client, string[]>();
  readonly #calls = new Map<Client, InputCall>();
  readonly #turns = new Map<Client, Promise<void>>();

  register(client: Client, secrets: readonly string[]) {
    this.#secrets.set(client, [...secrets]);
    client.setRequestHandler(ElicitRequestSchema, ({ params }, extra) => {
      if (params.mode === "url" || params.task)
        return decline("Only flat form input during a tool call is supported.");
      const call = this.#calls.get(client);
      if (!call?.caller.elicit || call.signal.aborted)
        return decline("Device input requires an active call from a plugin execution.");
      const pending = this.#forward(call, params, extra.signal);
      call.pending.add(pending);
      void pending.finally(() => call.pending.delete(pending)).catch(() => undefined);
      return pending;
    });
  }

  async turn(client: Client, signal: AbortSignal): Promise<() => void> {
    const previous = this.#turns.get(client) ?? Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    const next = previous.then(() => promise);
    this.#turns.set(client, next);
    void next.then(() => {
      if (this.#turns.get(client) === next) this.#turns.delete(client);
    });
    let onAbort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      signal.throwIfAborted();
      return resolve;
    } catch (error) {
      resolve();
      throw error;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  start(client: Client, caller: InputCaller, signal: AbortSignal) {
    const call = new InputCall(caller, this.#secrets.get(client) ?? [], signal);
    this.#calls.set(client, call);
    return call;
  }

  async finish(client: Client, call: InputCall) {
    this.#calls.delete(client);
    await call.close();
  }

  endRun(runId: RunId, generation?: number): void {
    for (const call of this.#calls.values()) {
      const run = call.caller.run;
      if (
        run?.runId === runId &&
        (generation === undefined || run.bindingGeneration === generation)
      )
        call.abort();
    }
  }

  async close() {
    await Promise.all([...this.#calls.values()].map((call) => call.close()));
  }

  async #forward(call: InputCall, params: FormParams, signal: AbortSignal): Promise<ElicitResult> {
    call.extend();
    const redactor = call.redactor();
    try {
      const answer = await call.caller.elicit!(
        JSON.parse(
          JSON.stringify({
            mode: "form",
            message: redactor.redactText(params.message),
            requestedSchema: {
              ...params.requestedSchema,
              properties: Object.fromEntries(
                Object.entries(params.requestedSchema.properties).map(([name, property]) => [
                  name,
                  {
                    ...property,
                    ...(property.title === undefined
                      ? {}
                      : { title: redactor.redactText(property.title) }),
                    ...(property.description === undefined
                      ? {}
                      : { description: redactor.redactText(property.description) }),
                  },
                ]),
              ),
            },
          }),
        ),
        AbortSignal.any([call.signal, signal]),
      );
      if (answer.action === "accept" && answer.content)
        call.secrets.push(...Object.values(answer.content).map(String));
      return answer.action === "accept"
        ? { action: "accept", content: (answer.content ?? {}) as ElicitResult["content"] }
        : { action: answer.action };
    } catch {
      return { action: "cancel" };
    }
  }
}

function decline(reason: string): ElicitResult {
  return { action: "decline", _meta: { "opensteer/reason": reason } };
}
