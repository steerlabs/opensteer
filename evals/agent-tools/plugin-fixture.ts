import { randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { isRecord } from "@opensteer/shared/isRecord";
import { deviceDispatch } from "../../apps/host/src/plugins/device-dispatch.js";
import { PluginExecutions } from "../../apps/host/src/plugins/plugin-executions.js";
import { localNamespace } from "../../apps/host/src/plugins/provider-names.js";
import type {
  PluginExecution,
  PluginHostProvider,
} from "../../apps/host/src/plugins/engine-protocol.js";
import type { EvalCase } from "./cases.js";
import { partialMatch } from "./grader.js";

const execFile = promisify(execFileCallback);

/** The plugin tools a case's `plugins` answer when it has no mock of its own for them. */
export const pluginFixtureTools = new Set([
  "plugin_search",
  "plugin_describe",
  "plugin_call",
  "plugin_execute",
  "opensteer_plugin_list",
]);

/**
 * Invented plugins behind the real plugin engine: its search, its refusals, its calls, its code
 * mode and its size limits are the product's own. Only what a tool answers comes from the case.
 */
export class PluginFixture {
  readonly #plugins: EvalCase["plugins"];
  readonly #providers: PluginHostProvider[];
  readonly #engine;
  /** The tools that ran, for answers a change of the agent's own alters. */
  readonly #ran = new Set<string>();

  constructor(
    plugins: EvalCase["plugins"],
    /** Every plugin tool that ran and what it answered, for the grader. */
    onCall: (tool: string, input: unknown, result: unknown) => void,
  ) {
    this.#plugins = plugins;
    this.#providers = plugins.map(({ name, slug, tools }) => {
      const id = `app_server_${slug}`;
      return {
        id,
        name,
        slug: localNamespace(slug, id),
        version: "dpl_eval",
        tools: tools.map(({ answer: _, ...tool }) => tool),
      };
    });
    const owner = "eval";
    this.#engine = deviceDispatch(
      {
        owner,
        providers: async () => this.#providers,
        authorize: async () => ({ allowed: true, grants: {} }),
        providerCall: async ({
          plugin,
          tool,
          input,
        }: {
          plugin: string;
          tool: string;
          input: unknown;
        }) => {
          const index = this.#providers.findIndex(({ id }) => id === plugin);
          const { slug, tools } = this.#plugins[index]!;
          const { answer } = tools.find(({ name }) => name === tool)!;
          const value: unknown = await fixtureAnswer(answer, input, (name) =>
            this.#ran.has(`${slug}.${name}`),
          );
          this.#ran.add(`${slug}.${tool}`);
          onCall(`${slug}.${tool}`, input, value);
          // A computer's tool says so itself when it failed.
          return isRecord(value) && typeof value.error === "string"
            ? {
                kind: "mcp",
                result: { isError: true, content: [{ type: "text", text: value.error }] },
              }
            : { kind: "value", value };
        },
        // Only what device work reads; the sandbox's own options have no use here.
      } as unknown as Parameters<typeof deviceDispatch>[0],
      { timeoutMs: 60_000, maxToolCalls: 100, interactionTtlMs: 60_000 },
    );
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const run = (operation: "search" | "describe" | "call" | "execute", input: unknown) =>
      this.#engine.request(
        // The engine runs programs through the same request; device work alone never needs one.
        operation as "call",
        input,
        { caller: `eval:${randomUUID()}`, mode: "automatic" },
        AbortSignal.timeout(60_000),
      ) as Promise<unknown>;
    switch (name) {
      case "plugin_search":
        return run("search", args);
      case "plugin_describe":
        return run("describe", args);
      case "opensteer_plugin_list":
        return this.#list(args);
      default: {
        const view = (await (name === "plugin_call"
          ? run("call", { calls: args.calls, preview: true })
          : run("execute", { code: args.code }))) as PluginExecution;
        return PluginExecutions.prototype.result.call(
          undefined as never,
          {
            id: view.id,
            state: view.state,
            requestId: null,
            reason: view.reason ?? null,
            result: view.result === undefined ? null : { data: view.result },
          } as never,
          true,
        );
      }
    }
  }

  /** As the product filters its list: by the whole query in the name, or by one ID. */
  #list({ query, pluginId, hasPage }: Record<string, unknown>) {
    const text = typeof query === "string" ? query.toLocaleLowerCase() : "";
    return {
      local: this.#providers
        .filter(
          ({ id, name }) =>
            hasPage !== true &&
            (pluginId === undefined || id === pluginId) &&
            name.toLocaleLowerCase().includes(text),
        )
        .map(({ id, name, slug, tools }) => ({
          id,
          name,
          slug,
          access: "all",
          status: "active",
          toolCount: tools.length,
          readOnlyToolCount: tools.filter(({ readOnly }) => readOnly).length,
        })),
      plugins: [],
      cursor: null,
    };
  }

  close(): Promise<void> {
    return this.#engine.close();
  }
}

/**
 * What a fixture tool answers: the value itself; with `$byArgs`, the first entry its input
 * matches; with `$list`, a long list of one item, where `#` is its number and `at` replaces some;
 * with `$sql`, what the input's `sql` reads from a database made by that script; with `$after`,
 * `changed` once the plugin's tool `call` ran and `before` until then.
 */
async function fixtureAnswer(
  answer: unknown,
  input: unknown,
  ran: (tool: string) => boolean,
): Promise<unknown> {
  if (!isRecord(answer)) return answer;
  if (isRecord(answer.$after))
    return fixtureAnswer(
      ran(String(answer.$after.call)) ? answer.$after.changed : answer.$after.before,
      input,
      ran,
    );
  if (Array.isArray(answer.$byArgs)) {
    const entry: unknown = answer.$byArgs.find(
      (candidate) => isRecord(candidate) && partialMatch(input, candidate.args ?? {}),
    );
    return fixtureAnswer(isRecord(entry) ? entry.answer : { error: "Not found" }, input, ran);
  }
  if (typeof answer.$sql === "string") {
    const sql = isRecord(input) ? input.sql : undefined;
    return typeof sql === "string" ? readSql(answer.$sql, sql) : { error: "sql is required" };
  }
  if (isRecord(answer.$list)) {
    const { count, item, at } = answer.$list;
    return Array.from({ length: Number(count) }, (_, index) =>
      isRecord(at) && String(index) in at
        ? at[String(index)]
        : (JSON.parse(JSON.stringify(item).replaceAll("#", String(index))) as unknown),
    );
  }
  return answer;
}

/**
 * The SQL is the agent's own, so it runs in a process of its own, only reads, and not for long: the
 * process ends itself in time, whatever became of this one.
 */
export async function readSql(script: string, sql: string, limitMs = 5_000): Promise<unknown> {
  const reader = execFile(process.execPath, ["--no-warnings", "-e", sqlReader], {
    env: {},
    maxBuffer: 4 * 1024 * 1024,
  });
  reader.child.stdin!.end(JSON.stringify({ script, sql, limitMs }));
  try {
    return JSON.parse((await reader).stdout);
  } catch {
    return { error: "The query took too long." };
  }
}
// A query blocks its thread, so another one watches the time.
const sqlReader = `
const { Worker } = require("node:worker_threads");
function read({ script, sql }) {
  const { DatabaseSync, constants: c } = require("node:sqlite");
  const reads = [c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE];
  const database = new DatabaseSync(":memory:");
  database.exec(script);
  database.setAuthorizer((action, name) =>
    reads.includes(action) || (action === c.SQLITE_PRAGMA && /^table_/u.test(name))
      ? c.SQLITE_OK
      : c.SQLITE_DENY,
  );
  const rows = [];
  for (const row of database.prepare(sql).iterate()) if (rows.push(row) === 200) break;
  return { rows };
}
const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
setTimeout(() => process.kill(process.pid, "SIGKILL"), input.limitMs).unref();
const source =
  "const { workerData, parentPort } = require('node:worker_threads');" + read +
  "let result; try { result = read(workerData); } catch (error) { result = { error: String(error) }; }" +
  "parentPort.postMessage(JSON.stringify(result));";
new Worker(source, { eval: true, workerData: input }).on("message", (text) => process.stdout.write(text));
`;
