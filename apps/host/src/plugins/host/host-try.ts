import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantOffersTool } from "@opensteer/agent-tools";
import { refused } from "@opensteer/core";
import {
  compile,
  type CredentialGrant,
  type Description,
  type Report,
} from "@opensteer/plugin-host/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { z } from "zod";
import { callerLineage } from "../../mcp/agent-caller.js";
import type { ToolCall } from "../../mcp/handlers/types.js";
import { executionResultBytes, type SandboxFiles } from "../engine-protocol.js";
import type { PluginAuthority } from "../plugin-authority.js";
import { HostBuildFiles } from "./host-builds.js";
import { HostInvocations, type HostCapabilityHandlers } from "./host-capabilities.js";
import { PluginHostClient } from "./host-client.js";
import { PluginHostError } from "./host-error.js";
import { invokeMcp, listPages, McpFailure } from "./host-mcp.js";
import { PluginHostProcess } from "./host-process.js";
import { toolPage } from "./host-tools.js";

const tryMs = 60_000;
type Call = ToolCall<"opensteer_plugin_try">;
type Batch = NonNullable<Report["batch"]>;
const message = (error: unknown) =>
  error instanceof Error ? error.message.slice(0, 2000) : "Plugin failed.";

function source(files: SandboxFiles["files"]) {
  const manifest = files.find((file) => file.path === "package.json");
  if (!manifest || !("content" in manifest) || "encoding" in manifest)
    throw new Error("Include package.json with dependencies.apps and dependencies.effect.");
  const packageJson = compile.shape.packageJson.parse(JSON.parse(manifest.content));
  if (!/^[~^]?(?:[2-9]|[1-9]\d+)(?:\.|$)/u.test(packageJson.dependencies?.apps ?? ""))
    throw new Error(
      "Only apps 2 or newer can be tried. Keep existing plugins in their own format.",
    );
  return {
    files: Object.fromEntries(
      files.map((file) => {
        if (!("content" in file)) throw new Error("Include the file contents for " + file.path);
        return [
          file.path,
          "encoding" in file ? { content: file.content, encoding: file.encoding } : file.content,
        ];
      }),
    ),
    packageJson,
  };
}

type FakeLink = { name: string; user?: string; grant: CredentialGrant };
function fakeLinks(
  slots: Description["accounts"],
  accounts: Call["input"]["accounts"],
): FakeLink[] {
  return Object.entries(accounts ?? {}).map(([key, value]) => {
    const [base, id] = key.split("#");
    const [name, user] = base!.split(":");
    const slot = slots.find((s) => s.name === name);
    if (
      !slot ||
      (slot.owner === "user") !== Boolean(user) ||
      Boolean(slot.many) !== Boolean(id) ||
      key !== name + (user ? ":" + user : "") + (id ? "#" + id : "")
    )
      throw refused(
        "bad_request",
        `Invalid fake account ${key}. Use slot for an app, slot:user for a person, and append #id for a many slot.`,
      );
    const { provider } = slot;
    const first = Object.entries(provider.auth)[0];
    if (!first) throw refused("bad_request", `No sign-in method for ${name}.`);
    const [method, auth] = first;
    const plain = auth.type === "secrets" ? (auth.plain ?? []) : [];
    const required = z
      .array(z.string())
      .parse((auth.type === "secrets" ? auth.fields : auth.response).required);
    const primary =
      auth.type === "oauth2" ? "access_token" : required.find((field) => !plain.includes(field));
    if (!primary) throw refused("bad_request", `No secret field for ${name}.`);
    const fields = typeof value === "string" ? { [primary]: value } : value;
    for (const field of required)
      if (!Object.hasOwn(fields, field))
        throw refused("bad_request", `Fake account ${key} needs field ${field}.`);
    return {
      name: slot.name,
      ...(user ? { user } : {}),
      grant: {
        accountId: id?.startsWith("acc_") ? id : "acc_" + (id ?? key),
        label: id ?? key,
        method,
        provider: provider.name,
        hosts: provider.hosts,
        fields,
        primary,
        plain,
        generation: 1,
      },
    };
  });
}

function capabilities(input: Call["input"]) {
  const links: FakeLink[] = [];
  const logs: Batch["logs"] = [];
  const runs: NonNullable<Batch["runs"]> = [];
  const record = (batch: Batch | null) => {
    if (!batch) return;
    logs.push(...batch.logs.slice(0, Math.max(0, 100 - logs.length)));
    runs.push(...(batch.runs ?? []));
  };
  const listed = (name: string, owner: { kind: "app" } | { kind: "user"; userId: string }) =>
    links
      .filter(
        (l) => l.name === name && l.user === (owner.kind === "user" ? owner.userId : undefined),
      )
      .map((l) => l.grant);
  const handlers: HostCapabilityHandlers = {
    "/capabilities/accounts/list": async ({ input: { name, owner } }) => ({
      ok: true,
      value: {
        accounts: listed(name, owner).map(({ accountId, label }) => ({ accountId, label })),
        url: null,
      },
    }),
    "/capabilities/accounts/owners": async ({ input: { name } }) => ({
      ok: true,
      value: links
        .filter((l) => l.name === name)
        .map(({ user, grant }) => ({
          owner: user ? { kind: "user" as const, userId: user } : { kind: "app" as const },
          accountId: grant.accountId,
          label: grant.label,
        })),
    }),
    "/capabilities/accounts/token": async ({ input: { account } }) => {
      const grant = listed(account.name, account.owner).find(
        (g) => account.accountId === undefined || g.accountId === account.accountId,
      );
      return grant
        ? { ok: true, value: grant }
        : {
            ok: false,
            error: { reason: "NotLinked", message: `No fake account for ${account.name}.` },
          };
    },
    "/capabilities/accounts/rejected": async () => ({ ok: true, value: { renewed: false } }),
    "/capabilities/settings/read": async () => ({
      ok: true,
      value: { values: input.settings ?? {}, version: "1", url: null },
    }),
    "/capabilities/pages/changed": async () => ({ ok: true }),
    "/capabilities/telemetry/export": async ({ input }) => {
      record(input.batch);
      return { ok: true };
    },
    "/report": async ({ input }) => {
      record(input.report.batch);
      return { ok: true };
    },
  };
  return { handlers, links, logs, runs };
}

export interface HostTryOptions {
  readonly selfOrigin: string;
  readonly folder: (directory: string) => Promise<Pick<SandboxFiles, "files">>;
  readonly npmRegistry?: string;
}

/** No active build, installed credentials, registry, or alarm owner. A private
 * workerd directory also isolates the outbound policy and same-digest builds. */
export class HostTry {
  readonly #busy = new Set<string>();
  readonly #options: HostTryOptions;
  constructor(options: HostTryOptions) {
    this.#options = options;
  }
  async run(call: Call, authority: Pick<PluginAuthority, "admit" | "authorize">) {
    const { caller, input } = call;
    const context = authority.admit(caller);
    if (
      caller.kind === "connection" ||
      !grantOffersTool(callerLineage(caller)?.grant, "opensteer_plugin_try", caller.accessMode)
    )
      throw refused("forbidden", "This caller cannot try plugin drafts.");
    if (input.allowNetwork && context.mode !== "automatic")
      throw refused("forbidden", "Trying with real network access requires Auto or Full access.");
    if (this.#busy.has(caller.key))
      throw refused("conflict", "A plugin try is already running for this caller.");
    this.#busy.add(caller.key);
    const signal = AbortSignal.any([
      AbortSignal.timeout(tryMs),
      ...(call.signal ? [call.signal] : []),
    ]);
    const authorize = async () => {
      signal.throwIfAborted();
      await call.checkLive?.();
      const permission = await authority.authorize(
        { ...context, operation: "call", write: !!input.allowNetwork },
        signal,
      );
      if (!permission.allowed) throw refused("forbidden", "This caller can no longer try plugins.");
    };
    try {
      await authorize();
      const { files } = await withTimeout(this.#options.folder(input.path), tryMs, {
        signal,
        timeoutError: () => new Error("The draft folder took too long to read."),
      });
      await authorize();
      const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-plugin-try-"));
      try {
        return await this.#try(
          dataDirectory,
          files,
          input,
          context.mode === "ask",
          authorize,
          signal,
        );
      } finally {
        await rm(dataDirectory, { recursive: true, force: true });
      }
    } finally {
      this.#busy.delete(caller.key);
    }
  }

  async #try(
    dataDirectory: string,
    files: SandboxFiles["files"],
    input: Call["input"],
    ask: boolean,
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ) {
    const { handlers, links, logs, runs } = capabilities(input);
    const invocations = new HostInvocations();
    const host = new PluginHostProcess({
      dataDirectory,
      invocations,
      handlers,
      credentialKey: randomBytes(32),
      selfOrigin: this.#options.selfOrigin,
      npmRegistry: this.#options.npmRegistry ?? "",
      offline: !input.allowNetwork,
    });
    const client = new PluginHostClient(host);
    const plugin = "try-" + randomUUID();
    const failed = (reason: string) => ({
      build: { ok: false, errors: [reason], warnings: [] },
      logs,
    });
    try {
      let request;
      try {
        request = source(files);
      } catch (error) {
        return failed(message(error));
      }
      const compiled = await client.compile(request, signal);
      if (!compiled.ok) return failed(compiled.error);
      const { digest: build, bytes, warnings } = compiled;
      await new HostBuildFiles(host.directory).putBuild(build, compiled.bundle);
      await authorize();
      const issue = (caller: string | null) =>
        invocations.issue({
          caller,
          plugin,
          build,
          links: links
            .filter((link) => !caller || !link.user || link.user === caller)
            .map((link) => link.grant.accountId),
        });
      const prepare = issue(null);
      let description;
      try {
        ({ description } = await client.prepare(plugin, build, prepare.invocation.id, signal));
      } catch (error) {
        if (error instanceof PluginHostError && error.kind === "plugin")
          return failed(message(error));
        throw error;
      } finally {
        prepare.release();
      }
      links.push(...fakeLinks(description.accounts, input.accounts));
      const results: unknown[] = [];
      const mcp = async (
        caller: string,
        method: string,
        params: Record<string, unknown>,
        revision?: string,
      ) => {
        await authorize();
        const { invocation, release } = issue(caller);
        try {
          return await invokeMcp(client, invocation, method, params, {
            signal,
            maximumBytes: method === "tools/list" ? 1024 * 1024 : executionResultBytes,
            ...(typeof params.name === "string"
              ? {
                  context: {
                    name: params.name,
                    kind: method === "tools/call" ? ("tool" as const) : ("mcp" as const),
                    via: "call",
                    reference: plugin,
                    ...(revision ? { revision } : {}),
                  },
                }
              : {}),
          });
        } finally {
          release();
        }
      };
      const list = async (user: string) =>
        description.mcp
          ? listPages(async (params) => {
              const page = toolPage.parse(await mcp(user, "tools/list", params));
              return { items: page.tools, nextCursor: page.nextCursor };
            })
          : [];
      const first = input.calls?.find((item) => "tool" in item)?.as ?? "test";
      const tools = await list(first);
      for (const call of input.calls ?? []) {
        await authorize();
        if ("job" in call) {
          const { invocation, release } = issue(null);
          try {
            const start = runs.length;
            const result = await client.run(
              plugin,
              { build, action: "runJob", run: { name: call.job }, once: true },
              invocation.id,
              signal,
            );
            results.push({ job: call.job, result, runs: runs.slice(start) });
          } finally {
            release();
          }
          continue;
        }
        const user = call.as ?? "test";
        const tool = (user === first ? tools : await list(user)).find((t) => t.name === call.tool);
        if (!tool) {
          results.push({ tool: call.tool, error: "Tool not listed for this caller." });
          continue;
        }
        const params = { name: call.tool, arguments: call.input };
        const metaRevision = tool._meta?.["com.opensteer/revision"];
        const revision = typeof metaRevision === "string" ? metaRevision : undefined;
        let wouldWaitForApproval = ask && tool.annotations?.readOnlyHint !== true;
        try {
          if (wouldWaitForApproval && tool._meta?.["com.opensteer/approval"] === "per-call") {
            const decision = await mcp(user, "opensteer/approval", params);
            if (decision.revision !== revision)
              throw new PluginHostError("plugin", "The tool changed during approval.");
            wouldWaitForApproval = decision.approval !== "allow";
          }
          const result = await mcp(user, "tools/call", params, revision);
          results.push({ tool: call.tool, wouldWaitForApproval, result });
        } catch (error) {
          if (!(
            error instanceof McpFailure ||
            (error instanceof PluginHostError && error.kind === "plugin")
          ))
            throw error;
          results.push({ tool: call.tool, wouldWaitForApproval, error: message(error) });
        }
      }
      await authorize();
      return {
        build: { ok: true, bytes, warnings, errors: [] },
        description,
        tools,
        results,
        logs,
      };
    } finally {
      await host.close();
    }
  }
}
