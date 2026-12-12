import { OpensteerError, type UserId } from "@opensteer/core";
import type { AesGcmSecretVault } from "@opensteer/access";
import {
  type PluginAgentStore,
  type PluginExecutionRecord as Row,
  type PluginHostCall,
} from "@opensteer/database";
import {
  canonical,
  defaultMcpLimits,
  parseToolPath,
  programNamespaces,
} from "@opensteer/plugin-engine-mcp";
import { z } from "zod";
import {
  directMcpResultBytes,
  executionResultBytes,
  jsonBytes,
  operations,
  pluginResultTooLarge,
  type PluginCaller,
  type PluginExecution,
  type PluginInput,
  type PluginExecutionTarget,
  type PluginJson,
  interactionBytes,
  pluginOwnerId,
} from "../engine-protocol.js";
import {
  changed,
  type HostTools,
  hostVersion,
  hostPath,
  type HostPlugin,
  type HostTool,
} from "./host-tools.js";
import { HostProgram } from "./host-program.js";
import {
  HostWaits,
  interaction,
  publicRound,
  questions,
  recordAnswer,
  slot,
  type HostReply,
  type Outcome,
  type Round,
  type Slot,
} from "./host-round.js";
import { PluginHostError } from "./host-error.js";
import { McpFailure } from "./host-mcp.js";

const ttl = 24 * 60 * 60_000;
const context = (row: Row) => ({ caller: row.caller, mode: row.mode });
const stopped = (row: Row, state: PluginExecution["state"], reason: string): HostReply => ({
  id: row.id,
  caller: row.caller,
  state,
  reason,
  drained: true,
  interaction: null,
});
const unknown =
  "outcome-unknown: The plugin may have made the change. Check the affected records with a safe read before repeating it.";
const contactLost = "contact-lost: The plugin did not return a complete answer.";
const invalidated =
  "context-changed: The plugin, version, accounts or arguments changed. Review them before making a new call.";
const message = (error: unknown) =>
  error instanceof Error ? error.message.slice(0, 2000) : "The plugin call failed.";
const approval = z.object({
  approval: z.enum(["allow", "ask"]).nullable(),
  revision: z.string().optional(),
});
const answer = z.object({
  content: z.array(z.record(z.string(), z.json())),
  structuredContent: z.json().optional(),
  isError: z.boolean().optional(),
});

export function interrupted(row: Row) {
  const sent = row.hostCall?.sentAt;
  return stopped(
    row,
    sent ? "interrupted" : "cancelled",
    sent
      ? row.hostCall!.calls.some((call) => !call.readOnly)
        ? unknown
        : contactLost
      : "The plugin call was cancelled before sending.",
  );
}

export function completed(
  row: Row,
  result: NonNullable<HostReply["result"]>,
  targets: PluginExecutionTarget[],
): HostReply {
  const maximum = result.hostPresentation === "mcp" ? directMcpResultBytes : executionResultBytes;
  if (jsonBytes(result) > maximum) return stopped(row, "interrupted", pluginResultTooLarge);
  return {
    id: row.id,
    caller: row.caller,
    state: "completed",
    drained: true,
    interaction: null,
    result,
    targets,
  };
}

interface Plan {
  round: Round;
  record: PluginHostCall;
  code?: string;
  tools?: HostTool[];
}

interface Program {
  worker: HostProgram;
  next: PromiseWithResolvers<HostReply>;
  resume?: PromiseWithResolvers<{ row: Row; round: Round }>;
  tools: Map<string, HostTool>;
  targets: PluginExecutionTarget[];
  signal: AbortSignal;
}

export class HostCalls {
  readonly tools: HostTools;
  readonly records: PluginAgentStore;
  readonly #waits: HostWaits;
  readonly #active = new Map<string, AbortController>();
  readonly #programs = new Map<string, Program>();
  readonly #expires = new Map<string, NodeJS.Timeout>();
  readonly #ttl: number;
  constructor(options: {
    tools: HostTools;
    records: PluginAgentStore;
    vault: Pick<AesGcmSecretVault, "seal" | "open">;
    interactionTtlMs?: number;
  }) {
    this.tools = options.tools;
    this.records = options.records;
    this.#waits = new HostWaits(options.vault);
    this.#ttl = options.interactionTtlMs ?? ttl;
  }

  async plan(
    owner: UserId,
    caller: PluginCaller,
    input: PluginInput<"call"> | PluginInput<"execute">,
    signal?: AbortSignal,
  ): Promise<Plan | undefined> {
    const started = Date.now();
    const calls =
      "calls" in input ? (Array.isArray(input.calls) ? input.calls : [input.calls]) : [];
    const paths = calls.map((call) => call.path);
    if (!(await this.tools.routes(owner, "code" in input ? input : { paths }))) return;
    if (calls.length > defaultMcpLimits.maxToolCalls)
      throw new OpensteerError({ code: "bad_request", message: "Too many plugin calls." });
    const apps = await this.tools.plugins(owner);
    const named =
      "code" in input
        ? programNamespaces(input.code).apps
        : new Set(paths.map((path) => parseToolPath(path).namespace));
    const selected = apps.filter((app) => named.has(app.namespace));
    const app = selected[0];
    if (!app) throw changed();
    const { tools, unavailableApps } = await this.tools.catalog(
      owner,
      caller,
      selected,
      paths,
      signal,
    );
    const slots = calls.map((call) => {
      const tool = tools.find((t) => canonical(t.path) === canonical(call.path));
      const item = slot(call.path, call.input, tool);
      if (!tool) {
        const app = selected.find((a) => a.namespace === parseToolPath(call.path).namespace);
        const blocked = unavailableApps.find((entry) => entry.app === app?.id)?.blocked;
        if (blocked) item.outcome = { ok: false, path: call.path, error: blocked };
      }
      return item;
    });
    const round: Round = {
      slots,
      batch: "calls" in input && Array.isArray(input.calls),
      program: "code" in input,
      remainingMs: defaultMcpLimits.timeoutMs - (Date.now() - started),
    };
    return {
      round,
      record: publicRound(app, round, 0),
      ...("code" in input ? { code: input.code, tools } : {}),
    };
  }

  async ownerTool(
    owner: UserId,
    input: { pluginId: string; tool: string; input: Record<string, PluginJson> },
    signal?: AbortSignal,
  ) {
    const app = (await this.tools.plugins(owner)).find((p) => p.id === input.pluginId);
    if (!app) throw changed();
    const path = hostPath(app, input.tool);
    const { tools } = await this.tools.catalog(
      owner,
      { caller: pluginOwnerId, mode: "automatic" },
      [app],
      [path],
      signal,
    );
    const tool = tools.find((t) => t.tool.name === input.tool);
    if (!tool) return;
    if (tool.blocked) throw new OpensteerError({ code: "conflict", message: tool.blocked.message });
    const round = {
      slots: [slot(path, input.input, tool)],
      program: false,
      batch: false,
      remainingMs: defaultMcpLimits.timeoutMs,
    };
    const record = publicRound(app, round, 0);
    return {
      record,
      readOnly: tool.readOnly,
      version: hostVersion(app),
      call: async (id: string, authorize: () => Promise<void>, signal: AbortSignal) => {
        const controller = new AbortController();
        this.#active.set(id, controller);
        const active = AbortSignal.any([signal, controller.signal]);
        try {
          const result = await this.tools.mcp(
            app,
            "tools/call",
            { name: input.tool, arguments: input.input },
            {
              maximumBytes: directMcpResultBytes,
              signal: active,
              context: {
                kind: "tool",
                via: "request",
                reference: id,
                name: input.tool,
                ...(tool.revision ? { revision: tool.revision } : {}),
              },
            },
            async () => {
              await authorize();
              if ((await this.tools.selection(app)).digest !== tool.selection) throw changed();
              active.throwIfAborted();
            },
          );
          await authorize();
          if (result.resultType === "input_required")
            throw new McpFailure(-32602, "This plugin needs a person’s answer. Use plugin_call.");
          return answer.parse(result);
        } finally {
          this.#active.delete(id);
        }
      },
    };
  }

  async #target(row: Row, s: Slot, signal?: AbortSignal) {
    const { ownerUserId: owner } = row;
    const target = s.target!;
    const app = (await this.tools.plugins(owner)).find((app) => app.id === target.plugin);
    if (!app || hostVersion(app) !== target.version) throw changed();
    const { tools } = await this.tools.catalog(owner, context(row), [app], [s.path], signal);
    const current = tools.find((t) => t.path === hostPath(app, s.name));
    if (
      !current ||
      current.blocked ||
      current.selection !== target.accountSelection ||
      current.readOnly === target.write ||
      current.revision !== s.revision ||
      canonical(current.path) !== canonical(s.path)
    )
      throw changed();
    await this.#authorize(row, current, signal);
    return current;
  }

  async #authorize(row: Row, tool: HostTool, signal?: AbortSignal) {
    const { app } = tool;
    const permission = await this.tools.options.authority.authorize(
      {
        ...context(row),
        operation: "callTool",
        plugin: app.id,
        version: hostVersion(app),
        tool: tool.tool.name,
        write: !tool.readOnly,
        execution: row.id,
      },
      signal,
    );
    if (
      !permission.allowed ||
      (permission.pinnedVersion && permission.pinnedVersion !== hostVersion(app))
    )
      throw changed();
    await this.tools.check(app);
    if ((await this.tools.selection(app)).digest !== tool.selection) throw changed();
    signal?.throwIfAborted();
  }

  async mayRead(owner: UserId, caller: PluginCaller, targets: PluginExecutionTarget[]) {
    const apps = await this.tools.plugins(owner);
    for (const target of targets) {
      const app = apps.find((a) => a.id === target.plugin);
      if (
        !app ||
        hostVersion(app) !== target.version ||
        (await this.tools.selection(app)).digest !== target.accountSelection
      )
        return false;
      const permission = await this.tools.options.authority.authorize({
        ...caller,
        plugin: app.id,
        operation: "resultAccess",
        version: target.version,
        write: target.write,
      });
      if (!permission.allowed) return false;
    }
    return true;
  }

  async #wait(
    row: Row,
    round: Round,
    app: HostPlugin,
    index: number,
    key?: string,
  ): Promise<HostReply> {
    const authority = this.tools.options.authority;
    const caller = authority.caller(row.caller);
    if (!caller) throw changed();
    const reply = interaction(row, round, index, this.#ttl, key);
    const record = publicRound(app, round, row.hostCall!.round + 1);
    const wait = await this.#waits.save(row, record, round, caller, authority.direct(row.caller));
    return { ...reply, wait };
  }

  async answer(row: Row, response: Parameters<typeof recordAnswer>[2]) {
    const { record, round, caller, direct } = await this.#waits.open(row);
    const s = round.slots[round.wait!.index]!;
    await this.#target(row, s);
    recordAnswer(row, round, response);
    return this.#waits.save(
      row,
      record,
      round,
      caller,
      direct && this.tools.options.authority.direct(row.caller),
    );
  }

  async #send(
    row: Row,
    s: Slot,
    tool: HostTool,
    signal: AbortSignal,
    deadline: number,
    direct: boolean,
  ) {
    const params = {
      name: s.name,
      arguments: JSON.parse(s.input),
      ...(s.pending ? { requestState: s.pending.requestState, inputResponses: s.answers } : {}),
    };
    try {
      const result = await this.tools.mcp(
        tool.app,
        "tools/call",
        params,
        {
          signal,
          timeoutMs: Math.max(1, deadline - Date.now()),
          maximumBytes: direct
            ? directMcpResultBytes
            : Math.max(executionResultBytes, interactionBytes) + 1024,
          context: {
            kind: "tool",
            via: this.#programs.has(row.id) ? "execute" : "call",
            reference: row.id,
            name: s.name,
            approval: s.approval ?? null,
            ...(s.revision ? { revision: s.revision } : {}),
          },
        },
        () => this.#authorize(row, tool, signal),
      );
      if (result.resultType === "input_required") {
        s.pending = questions(result);
        s.answers = {};
        return;
      }
      const reply = answer.parse(result);
      const value = reply.structuredContent === undefined ? reply.content : reply.structuredContent;
      const attachment =
        direct && (reply.isError === true || reply.content.some((c) => c.type !== "text"));
      const outcome: Outcome = {
        path: s.path,
        ok: reply.isError !== true,
        ...(attachment ? {} : { value }),
        ...(reply.isError
          ? {
              error: {
                message: String(
                  reply.content.find((c) => c.type === "text")?.text ?? "The plugin tool failed.",
                ).slice(0, 2000),
              },
            }
          : {}),
        ...(attachment ? { mcp: z.record(z.string(), z.json()).parse(reply) } : {}),
      };
      if (jsonBytes(outcome) > (attachment ? directMcpResultBytes : executionResultBytes))
        throw new Error(pluginResultTooLarge);
      s.outcome = outcome;
      delete s.pending;
    } catch (error) {
      const known =
        error instanceof McpFailure ||
        (error instanceof PluginHostError && ["not-started", "refused"].includes(error.kind)) ||
        (error instanceof OpensteerError && error.reason === "context-changed");
      if (!known) throw error;
      s.outcome = { path: s.path, ok: false, error: { message: message(error) } };
    }
  }

  async #advance(row: Row, round: Round, signal: AbortSignal): Promise<HostReply> {
    const started = Date.now();
    if (round.remainingMs <= 0) throw new Error("Plugin call timed out before sending.");
    const active = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.max(1, Math.ceil(round.remainingMs))),
    ]);
    const ready: { s: Slot; tool: HostTool }[] = [];
    const wait = (app: HostPlugin, index: number, key?: string) => {
      round.remainingMs -= Date.now() - started;
      return this.#wait(row, round, app, index, key);
    };
    for (const [i, s] of round.slots.entries()) {
      if (s.outcome) continue;
      const tool = await this.#target(row, s, active);
      if (row.mode === "ask" && s.review && !s.approval) {
        if (tool.tool.meta["com.opensteer/approval"] === "per-call") {
          const decision = approval.parse(
            await this.tools.mcp(
              tool.app,
              "opensteer/approval",
              { name: s.name, arguments: JSON.parse(s.input) },
              {
                signal: active,
                context: { kind: "mcp", via: "call", reference: row.id, name: s.name },
              },
              () => this.#authorize(row, tool, active),
            ),
          );
          if (decision.revision !== s.revision) throw changed();
          if (decision.approval === "allow") s.review = false;
        }
        if (s.review) return wait(tool.app, i);
      }
      const key = Object.keys(s.pending?.inputRequests ?? {}).find(
        (k) => !Object.hasOwn(s.answers, k),
      );
      if (key) return wait(tool.app, i, key);
      ready.push({ s, tool });
    }
    if (ready.length) {
      active.throwIfAborted();
      const claimed = await this.records.claimHostSend(row.id, row.hostCall!.round, row.hostCall);
      if (!claimed) throw changed();
      const sent = await Promise.allSettled(
        ready.map(({ s, tool }) =>
          this.#send(
            claimed,
            s,
            tool,
            active,
            started + round.remainingMs,
            !round.batch && !round.program,
          ),
        ),
      );
      const failure = sent.find((item) => item.status === "rejected");
      if (failure) throw failure.reason;
      for (const { s, tool } of ready) {
        await this.#authorize(row, tool, active);
        if (!s.outcome && s.pending)
          return wait(tool.app, round.slots.indexOf(s), Object.keys(s.pending.inputRequests)[0]);
      }
    }
    const outcomes = round.slots.map((s) => s.outcome!);
    const targets = round.slots.flatMap((s) => (s.target ? [s.target] : []));
    if (round.batch && !(await this.mayRead(row.ownerUserId, context(row), targets)))
      throw changed();
    const toolCalls = outcomes.map((o) => ({
      name: canonical(o.path),
      outcome: o.ok ? "success" : "failure",
    }));
    const presentation = outcomes.some((o) => o.mcp)
      ? "mcp"
      : outcomes.some((o) => o.error?.code)
        ? "blocked"
        : undefined;
    return completed(
      row,
      {
        status: "completed",
        execution: {
          ok: true,
          value: z.json().parse(round.batch ? outcomes : outcomes[0]),
          toolCalls,
        },
        ...(presentation ? { hostPresentation: presentation } : {}),
        ...(presentation === "mcp" ? { hostMcp: true } : {}),
      },
      targets,
    );
  }

  async #run(row: Row, round: Round, signal: AbortSignal): Promise<HostReply> {
    try {
      return await this.#advance(row, round, signal);
    } catch (error) {
      const current = await this.records.execution(row.id);
      if (current?.hostCall?.sentAt) {
        const reply = interrupted(current);
        return { ...reply, reason: `${reply.reason} ${message(error)}` };
      }
      return stopped(
        row,
        "failed",
        error instanceof OpensteerError && error.reason === "context-changed"
          ? invalidated
          : message(error),
      );
    }
  }

  async execute(row: Row, plan: Plan, signal: AbortSignal) {
    const controller = new AbortController();
    this.#active.set(row.id, controller);
    const lifetime = AbortSignal.any([signal, controller.signal]);
    try {
      if (plan.code === undefined) return await this.#run(row, plan.round, lifetime);
      return await this.#program(row, plan, lifetime);
    } finally {
      this.#active.delete(row.id);
    }
  }

  async resume(row: Row, signal?: AbortSignal): Promise<HostReply> {
    this.#clearTimer(row.id);
    const { record, round } = await this.#waits.open(row);
    if (round.expiresAt && Date.now() >= round.expiresAt)
      return stopped(row, "expired", "The plugin question expired.");
    const running = await this.records.moveHostCall(row, "running", record, {
      requestId: null,
      interactionId: null,
    });
    if (!running) throw changed();
    const controller = new AbortController();
    this.#active.set(row.id, controller);
    const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      if (!round.program) return await this.#run(running, round, lifetime);
      const program = this.#programs.get(row.id);
      if (!program?.resume)
        return stopped(
          row,
          "interrupted",
          "Plugin program interrupted. Check earlier calls before continuing.",
        );
      program.signal = lifetime;
      program.worker.resume();
      program.resume.resolve({ row: running, round });
      delete program.resume;
      return await this.#drive(program);
    } finally {
      this.#active.delete(row.id);
    }
  }

  async #drive(program: Program) {
    const abort = () => program.worker.cancel();
    const signal = program.signal;
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      return await program.next.promise;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  #program(initial: Row, plan: Plan, signal: AbortSignal) {
    let queue = Promise.resolve();
    const program: Program = {
      next: Promise.withResolvers<HostReply>(),
      targets: [],
      signal,
      tools: new Map(plan.tools!.map((t) => [canonical(t.path), t])),
      worker: new HostProgram(
        plan.code!,
        plan.tools!.map((t) => canonical(t.path)),
        async (name, input) => {
          const work = queue.then(() => this.#step(initial, program, name, input));
          queue = work.then(
            () => {},
            () => {},
          );
          return work;
        },
        plan.round.remainingMs,
      ),
    };
    this.#programs.set(initial.id, program);
    void program.worker.result
      .then(
        async (result) => {
          if (!(await this.mayRead(initial.ownerUserId, context(initial), program.targets))) {
            program.next.resolve(stopped(initial, "interrupted", invalidated));
            return;
          }
          program.next.resolve(
            completed(initial, { status: "completed", execution: result }, program.targets),
          );
        },
        async (error: unknown) => {
          // A worker deadline or crash also ends any tool the worker was awaiting.
          this.#active.get(initial.id)?.abort();
          const row = await this.records.execution(initial.id);
          program.next.resolve(
            row?.hostCall?.sentAt
              ? interrupted(row)
              : stopped(initial, "interrupted", message(error)),
          );
        },
      )
      .catch((error: unknown) => {
        program.next.reject(error);
      })
      .finally(() => this.#programs.delete(initial.id));
    return this.#drive(program);
  }

  async #step(initial: Row, program: Program, name: string, input: unknown): Promise<unknown> {
    if (this.#programs.get(initial.id) !== program) throw changed();
    const owner = initial.ownerUserId;
    const ctx = context(initial);
    if (name === "search" || name === "search.global") {
      const found = await this.tools.search(
        owner,
        ctx,
        operations.search.input.parse(input ?? {}),
        program.signal,
        true,
      );
      if (name === "search") return found;
      const paths = found.items.map((i) => i.path);
      const detail = await this.tools.describe(owner, ctx, { paths }, program.signal, true);
      return {
        ...found,
        items: detail.items.map((i) => ({ ...i, signature: i.path + (i.signature ?? "") })),
      };
    }
    if (name === "search.describe")
      return this.tools.describe(
        owner,
        ctx,
        operations.describe.input.parse(input),
        program.signal,
        true,
      );
    const tool = program.tools.get(name);
    if (!tool) throw changed();
    if (tool.blocked) return { kind: "blocked", blocked: tool.blocked };
    const { app } = tool;
    const s = slot(name, z.json().parse(input ?? {}), tool);
    let round: Round = {
      slots: [s],
      batch: false,
      program: true,
      remainingMs: defaultMcpLimits.timeoutMs,
    };
    const previous = await this.records.execution(initial.id);
    if (previous?.state !== "running" || !previous.hostCall) throw changed();
    const moved = await this.records.moveHostCall(
      previous,
      "running",
      publicRound(app, round, previous.hostCall.round + 1),
    );
    if (!moved) throw changed();
    let row = moved;
    for (;;) {
      const reply = await this.#run(row, round, program.signal);
      if (reply.state === "waiting") {
        program.worker.pause();
        program.resume = Promise.withResolvers();
        const next = program.next;
        program.next = Promise.withResolvers();
        next.resolve(reply);
        ({ row, round } = await program.resume.promise);
        continue;
      }
      if (reply.state !== "completed") {
        program.next.resolve(reply);
        program.worker.cancel();
        throw new Error(reply.reason);
      }
      program.targets.push(...(reply.targets ?? []));
      const outcome = round.slots[0]!.outcome!;
      if (!outcome.ok) throw new Error(outcome.error?.message ?? "Tool failed");
      return outcome.value;
    }
  }

  #clearTimer(id: string) {
    clearTimeout(this.#expires.get(id));
    this.#expires.delete(id);
  }

  expire(row: Row, at: number, onExpire: () => Promise<void>) {
    this.#clearTimer(row.id);
    this.#expires.set(
      row.id,
      setTimeout(
        () => {
          void onExpire().catch(this.tools.options.onError);
        },
        Math.max(0, at - Date.now()),
      ).unref(),
    );
  }

  async recover(row: Row, onExpire: () => Promise<void>): Promise<HostReply | undefined> {
    if (this.#active.has(row.id) || this.#programs.has(row.id)) return;
    if (row.state === "running") return interrupted(row);
    try {
      const { round, caller, direct } = await this.#waits.open(row);
      if (round.program)
        return stopped(
          row,
          "interrupted",
          "The live plugin program ended. Check earlier calls before continuing.",
        );
      const authority = this.tools.options.authority;
      authority.restoreHostScope(
        row,
        caller,
        direct
          ? {
              ...direct,
              operation: {
                ...direct.operation,
                signal: new AbortController().signal,
                deadline: Date.now() + this.#ttl,
                recheck: () => authority.assert(context(row), "resume", direct.plugin, row.id),
              },
            }
          : undefined,
      );
      if (round.expiresAt) this.expire(row, round.expiresAt, onExpire);
      return undefined;
    } catch {
      return stopped(row, "interrupted", invalidated);
    }
  }

  cancel(id: string) {
    this.#clearTimer(id);
    this.#active.get(id)?.abort();
    const program = this.#programs.get(id);
    program?.resume?.reject(new Error("Plugin program cancelled."));
    program?.worker.cancel();
  }

  close() {
    for (const id of new Set([
      ...this.#active.keys(),
      ...this.#programs.keys(),
      ...this.#expires.keys(),
    ]))
      this.cancel(id);
  }
}
