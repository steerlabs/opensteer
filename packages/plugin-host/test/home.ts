import { randomUUID, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  account,
  callbacks,
  headers,
  routes,
  type Callback,
  type CallbackInput,
  type CredentialGrant,
  type Compile,
  type Input,
  type Output,
  type Route,
  type Stamp,
  unframe,
} from "../src/protocol.ts";
import { Workerd } from "./workerd.ts";

const text = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const part of req) chunks.push(part);
  return Buffer.concat(chunks).toString("utf8");
};
export async function fixture(name: string) {
  const root = join(import.meta.dirname, "fixtures", name);
  const files: Record<string, string> = {};
  for (const path of await readdir(root, { recursive: true }))
    if (/\.(?:ts|sql)$/u.test(path))
      files[path.replaceAll("\\", "/")] = await readFile(join(root, path), "utf8");
  return files;
}

interface RequestOptions {
  plugin?: string;
  user?: string;
  build?: string;
  invocation?: string;
  deadline?: number;
  /** When the invocation must end; the worker's own limit when absent. */
  endsBy?: number;
}
interface Link {
  plugin: string;
  slot: string;
  owner: string;
  grant: CredentialGrant;
}
interface RequestLog {
  url: URL;
  headers: IncomingMessage["headers"];
  body: string;
}
export class Home {
  reports: CallbackInput<"/report">[] = [];
  calls: { path: Callback; input: CallbackInput<Callback> }[] = [];
  provider: RequestLog[] = [];
  links: Link[] = [];
  tickets = new Map<string, { plugin: string; build: string; user: string | null }>();
  builds = new Map<string, string>();
  registry?: (url: URL, res: ServerResponse) => void;
  beforeCallback?: (path: Callback, plugin: string) => Promise<void>;
  /** Runs once the worker has been sent the answer to a callback. */
  answered?: (path: Callback, input: CallbackInput<Callback>) => void;
  /** Like the Home, the only clock: when each plugin is next due, and the wake running now. */
  readonly #due = new Map<string, { at: number; timer?: ReturnType<typeof setTimeout> }>();
  readonly #waking = new Map<string, Promise<unknown>>();
  worker = new Workerd(
    (req, res) => {
      void text(req)
        .then(async (data) => {
          const path = req.url as Callback;
          const input: CallbackInput<Callback> = callbacks[path].input.parse(JSON.parse(data));
          this.calls.push({ path, input });
          const ticket = this.tickets.get(input.invocation);
          if (!ticket || ticket.plugin !== input.plugin || ticket.build !== input.build) {
            res.writeHead(403).end();
            return;
          }
          if (this.beforeCallback) await this.beforeCallback(path, input.plugin);
          let answer: unknown = { ok: true };
          if (path === "/report") {
            const message = callbacks[path].input.parse(input);
            this.reports.push(message);
            if (message.report.nextWakeAt !== null)
              this.schedule(message.plugin, message.report.nextWakeAt);
          }
          if (path === "/work-queued") this.schedule(input.plugin, Date.now());
          if (path === "/capabilities/settings/read")
            answer = { ok: true, value: { values: {}, version: "1", url: null } };
          if (path.startsWith("/capabilities/accounts/")) {
            const ref = "account" in input ? account.parse(input.account) : undefined;
            const owner =
              ref?.owner ?? ("owner" in input ? account.shape.owner.parse(input.owner) : undefined);
            const requested = owner?.kind === "user" ? owner.userId : owner?.kind;
            const slot = ref?.name ?? ("name" in input ? input.name : null);
            // An app account belongs to no person, so background work without a caller uses it.
            const holder = requested === "app" ? "app" : ticket.user;
            const visible = this.links.filter(
              (link) =>
                link.plugin === ticket.plugin &&
                link.slot === slot &&
                link.owner === holder &&
                (requested === undefined || requested === link.owner),
            );
            const selected = visible.find(
              (link) => !ref?.accountId || link.grant.accountId === ref.accountId,
            );
            const accounts = visible.map(({ grant: { accountId, label } }) => ({
              accountId,
              label,
            }));
            if (path.endsWith("/list")) answer = { ok: true, value: { accounts, url: null } };
            else if (path.endsWith("/owners"))
              answer = {
                ok: true,
                value: accounts.map((a) => ({
                  ...a,
                  owner: { kind: "user", userId: ticket.user },
                })),
              };
            else if (!selected)
              answer = { ok: false, error: { reason: "NotLinked", message: "No linked account" } };
            else if ("generation" in input)
              answer = {
                ok: true,
                value: {
                  renewed:
                    input.generation === selected.grant.generation &&
                    "accountId" in input &&
                    input.accountId === selected.grant.accountId,
                },
              };
            else answer = { ok: true, value: selected.grant };
          }
          res.end(JSON.stringify(callbacks[path].output.parse(answer)));
          this.answered?.(path, input);
        })
        .catch((error) => res.writeHead(500).end(String(error)));
    },
    (req, res) => {
      void text(req)
        .then((body) => {
          const url = new URL(
            req.url!,
            req.headers["x-forwarded-proto"] + "://" + req.headers.host,
          );
          this.provider.push({ url, headers: req.headers, body });
          if (this.registry) return this.registry(url, res);
          const token = req.headers.authorization?.slice(7);
          const link = this.links.find((l) => l.grant.fields.api_key === token);
          res.setHeader("content-type", "application/json");
          if (url.pathname === "/legacy") {
            const accepted = this.links.some(
              (l) => l.grant.fields.api_key === JSON.parse(body).apiKey,
            );
            res.end(JSON.stringify({ accepted }));
          } else if (!link) res.writeHead(401).end("{}");
          else
            res.end(
              JSON.stringify({
                account: link.grant.label,
                balance: 42,
                echoed: token,
                transferId: "t-1",
              }),
            );
        })
        .catch((error) => res.writeHead(500).end(String(error)));
    },
  );

  link(plugin: string, owner: string, label: string) {
    const grant = {
      accountId: "acc_" + randomUUID(),
      label,
      provider: "Bank",
      primary: "api_key",
      method: "key",
      generation: 3,
      fields: { api_key: "fake-" + randomUUID(), region: "east" },
      plain: ["region"],
      hosts: ["api.bank.example"],
    };
    this.links.push({ plugin, slot: "bank", owner, grant });
    return grant;
  }

  /** A raw entrypoint can exercise RPC boundaries the authoring framework hides. */
  async stageModule(plugin: string, code: string) {
    const bundle = JSON.stringify({ modules: { "app.js": code }, migrations: [] });
    const digest = createHash("sha256").update(bundle).digest("hex");
    await this.worker.put(digest, bundle);
    this.builds.set(plugin, digest);
    return digest;
  }
  async stage(plugin: string, files: Compile["files"], packageJson: Compile["packageJson"] = {}) {
    const result = await this.control("/__host/compile", { files, packageJson });
    if (!result.ok) throw new Error(result.error + "\n" + this.worker.log);
    await this.worker.put(result.digest, result.bundle);
    this.builds.set(plugin, result.digest);
    return result;
  }

  /** Prepares and activates the staged build; like the Home's commit, that makes it due now. */
  async install(plugin: string) {
    const build = this.builds.get(plugin)!;
    const prepared = await this.control("/__host/prepare", { build }, { plugin });
    await this.control("/__host/activate", { build }, { plugin });
    this.schedule(plugin, Date.now());
    return prepared;
  }

  /** Wakes the plugin's staged build under a fresh grant, after any wake already running. */
  wake(plugin: string, options: RequestOptions = {}) {
    const before = this.#waking.get(plugin);
    const wake = (async () => {
      await before?.catch(() => {});
      return this.control(
        "/__host/wake",
        { build: this.builds.get(plugin)! },
        { ...options, plugin },
      );
    })();
    const settled = wake.catch(() => {});
    this.#waking.set(plugin, settled);
    void settled.then(() => {
      if (this.#waking.get(plugin) === settled) this.#waking.delete(plugin);
    });
    return wake;
  }

  /** A report or queued work says the plugin is due at `at`: wake it then, once. */
  schedule(plugin: string, at: number) {
    const due = this.#due.get(plugin);
    if (due && due.at <= at) return;
    clearTimeout(due?.timer);
    const timer = setTimeout(
      () => {
        this.#due.delete(plugin);
        // A plugin removed or replaced meanwhile refuses the wake, as the Home expects.
        void this.wake(plugin).catch(() => {});
      },
      Math.max(0, at - Date.now()),
    );
    timer.unref();
    this.#due.set(plugin, { at, timer });
  }

  /** Forgets every due wake, as a Home that stops its clock. */
  stopClock() {
    for (const due of this.#due.values()) clearTimeout(due.timer);
    this.#due.clear();
  }
  async request(path: string, init: RequestInit = {}, options: RequestOptions = {}) {
    const {
      plugin = "test",
      user,
      invocation = randomUUID(),
      build = this.builds.get(plugin) ?? "0".repeat(64),
    } = options;
    const stamp: Stamp = { plugin, build, invocation };
    this.tickets.set(stamp.invocation, { plugin, build, user: user ?? null });
    const h = new Headers(init.headers);
    h.set(headers.plugin, plugin);
    h.set(headers.build, build);
    if (user) h.set(headers.caller, user);
    h.set(
      headers.context,
      JSON.stringify({
        invocation,
        via: "request",
        kind: "request",
        name: path,
        build,
        reference: null,
        firstResponseBy: options.deadline,
        endsBy: options.endsBy,
      }),
    );
    const response = await this.worker.request(path, { ...init, headers: h });
    if (!response.body || !response.headers.has(headers.framed)) return response;
    // The plugin's body, as the Home reads it from its frames.
    const own = new Headers(response.headers);
    own.delete(headers.framed);
    return new Response(
      unframe(response.body, () => new Error("The plugin's answer was cut short.")),
      { status: response.status, statusText: response.statusText, headers: own },
    );
  }

  async control<R extends Route>(
    path: R,
    body: Input<R>,
    options: RequestOptions = {},
  ): Promise<Output<R>> {
    const response = await this.request(
      path,
      { method: path === "/__host/health" ? "GET" : "POST", body: JSON.stringify(body) },
      options,
    );
    return routes[path].output.parse(await this.decode(response)) as Output<R>;
  }
  async decode(response: Response) {
    const data = await response.text();
    if (!response.ok)
      throw new Error(`${response.status} ${data.slice(0, 500)}\n${this.worker.log}`);
    return JSON.parse(data);
  }
  async rows(plugin: string, sql: string) {
    const result = await this.control(
      "/__host/query",
      { sql, maxRows: 1000, maxBytes: 1000000, maxCellChars: 1000 },
      { plugin },
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.value.rows;
  }
  async mcp(plugin: string, user: string, method: string, params: Record<string, unknown> = {}) {
    return this.decode(
      await this.request(
        "/mcp",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": method,
            ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            id: 1,
            jsonrpc: "2.0",
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name: "home", version: "1" },
                "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
              },
            },
          }),
        },
        { plugin, user },
      ),
    );
  }
  async tool(
    plugin: string,
    user: string,
    name: string,
    args: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) {
    return this.mcp(plugin, user, "tools/call", { name, arguments: args, ...extra });
  }
}
