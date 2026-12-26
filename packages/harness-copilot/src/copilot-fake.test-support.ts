import type { PermissionHandlerInvocation, SessionEvent } from "@microsoft/copilot-sdk";
import { Deferred, type HarnessProviderState } from "@opensteer/harness";
import type { CopilotRuntime, CopilotRuntimeOptions } from "./runtime.js";

type Data = Record<string, unknown>;
type Options = {
  readonly events: { readonly onEvent: (event: SessionEvent) => void };
  readonly interaction: Record<string, (request: unknown) => unknown>;
  readonly permissions: {
    readonly onRequest: (request: unknown, invocation: unknown) => unknown;
  };
} & Data;

export interface FakeTask {
  readonly command?: string;
  readonly description?: string;
  readonly id: string;
  readonly status: string;
  readonly type: "agent" | "shell";
}

/**
 * Copilot's runtime as the driver sees it. Like the real one it sends events
 * inside `send`, before that resolves, and one at a time in the order written.
 */
export class FakeCopilot {
  readonly calls: { readonly args: unknown; readonly name: string }[] = [];
  readonly opened: CopilotRuntimeOptions[] = [];
  account: Data = {};
  agents: Data[] = [];
  /** How Copilot reports that it picks the model itself. */
  auto: Data | undefined;
  auth: Data = { authType: "user", isAuthenticated: true, login: "ada" };
  inUse = false;
  /** Holds the task list back, and with it the end of a Run. */
  listing: Promise<void> | undefined;
  managedMode: string | undefined;
  models: Data[] = [
    {
      billing: {},
      capabilities: { limits: { max_prompt_tokens: 128_000 }, supports: { vision: true } },
      id: "gpt-6",
      name: "GPT-6",
      supportedReasoningEfforts: ["low", "high"],
    },
  ];
  /** Answers every message; the default reads it, replies and goes idle. */
  onSend: (message: { clientTurnId: string; prompt: string }) => Promise<void> | void = ({
    clientTurnId,
  }) => {
    this.read(clientTurnId);
    this.emit("assistant.message", { content: "Hello.", messageId: "m1" });
    this.emit("assistant.idle", {});
  };
  options: Options | undefined;
  /** A call the runtime takes and does not answer until `owed` settles, which is never by default. */
  owes: string | undefined;
  owed: Promise<void> = new Promise(() => undefined);
  ownModels: { models: Data[]; providers: Data[] } = { models: [], providers: [] };
  quota: Data = {};
  refuse: (call: string) => Error | undefined = () => undefined;
  settings: Data = {};
  signIn: Data[] = [];
  tasks: FakeTask[] = [];
  todos: Data[] = [];
  trusted = false;
  version = "1.0.129";
  readonly exit = new Deferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  #sent = 0;

  /** Every call made to `name`, by its arguments. */
  called(name: string): readonly unknown[] {
    return this.calls.filter((call) => call.name === name).map(({ args }) => args);
  }

  emit(type: string, data: Data, extra: Data = {}): void {
    this.options!.events.onEvent({
      data,
      id: `event-${String(this.calls.length)}`,
      timestamp: "",
      type,
      ...extra,
    } as unknown as SessionEvent);
  }

  read(clientTurnId: string): void {
    this.emit("user.message", { clientTurnId, content: "" });
  }

  ask(promptRequest: Data, invocation: Partial<PermissionHandlerInvocation> = {}) {
    return Promise.resolve(
      this.options!.permissions.onRequest(
        { kind: promptRequest.kind, toolCallId: promptRequest.toolCallId },
        { promptRequest, requestId: "permission-1", sessionId: "s", ...invocation },
      ),
    );
  }

  readonly open = async (options: CopilotRuntimeOptions): Promise<CopilotRuntime> => {
    this.opened.push(options);
    return {
      client: this.#client() as unknown as CopilotRuntime["client"],
      close: async () => {
        this.calls.push({ args: undefined, name: "close" });
        this.exit.resolve({ code: 0, signal: null });
      },
      exited: this.exit.promise,
      stderrTail: { tail: () => "" } as CopilotRuntime["stderrTail"],
    };
  };

  #call<T>(name: string, answer: (args: any) => Promise<T> | T) {
    return async (args?: unknown): Promise<T> => {
      this.calls.push({ args, name });
      const refusal = this.refuse(name);
      if (refusal) throw refusal;
      if (this.owes === name) await this.owed;
      return answer(args);
    };
  }

  #client() {
    const native = this.#native();
    return {
      createSession: this.#call("create", (options: Options) => {
        // An isolated helper conversation has no event handler of its own.
        if ("onEvent" in (options.events ?? {})) this.options = options;
        return native;
      }),
      deleteSession: this.#call("delete", () => undefined),
      getAuthStatus: this.#call("auth", () => this.auth),
      getStatus: this.#call("status", () => ({ version: this.version })),
      listModels: this.#call("models", () => this.models),
      resumeSession: async (reference: string, options: Options) => {
        this.calls.push({ args: { reference, ...options }, name: "resume" });
        const refusal = this.refuse("resume");
        if (refusal) throw refusal;
        this.options = options;
        return native;
      },
      rpc: {
        account: {
          authenticate: {
            advance: this.#call("signin.advance", () => this.signIn.shift()),
            begin: this.#call("signin.begin", () => ({ flowId: "flow" })),
            cancel: this.#call("signin.cancel", () => undefined),
          },
          getCurrentAuth: this.#call("account", () => ({
            authInfo: { copilotUser: this.account },
          })),
          getQuota: this.#call("quota", () => ({ quotaSnapshots: this.quota })),
          logoutCurrent: this.#call("logout", () => undefined),
        },
        agents: { discover: this.#call("agents.discover", () => ({ agents: this.agents })) },
        mcp: { discover: this.#call("mcp.discover", () => ({ servers: [{ name: "theirs" }] })) },
        models: {
          list: this.#call("models.list", () => ({ auto: this.auto, models: this.models })),
        },
        providers: { config: { read: this.#call("providers", () => this.ownModels) } },
        sessions: {
          checkInUse: this.#call("inUse", ({ sessionIds }) => ({
            inUse: this.inUse ? sessionIds : [],
          })),
        },
        skills: { discover: this.#call("skills", () => ({ skills: [] })) },
        user: { settings: { get: this.#call("settings", () => ({ settings: this.settings })) } },
      },
    };
  }

  #native() {
    return {
      abort: this.#call("abort", () => this.emit("assistant.idle", { aborted: true })),
      disconnect: this.#call("disconnect", () => undefined),
      rpc: {
        account: { setActive: this.#call("setActive", () => undefined) },
        agent: { list: this.#call("agent.list", () => ({ agents: this.agents })) },
        commands: {
          invoke: this.#call("commands.invoke", ({ input, name }) => ({
            kind: "agent-prompt",
            prompt: `EXPANDED ${name} ${input}`,
          })),
          list: this.#call("commands.list", () => ({
            commands: [
              { kind: "builtin", name: "review" },
              { kind: "builtin", name: "theme" },
            ],
          })),
        },
        history: {
          abortManualCompaction: this.#call("abortCompaction", () => undefined),
          compact: this.#call("compact", () => ({ success: true })),
        },
        mcp: {
          disable: this.#call("mcp.disable", () => undefined),
          enable: this.#call("mcp.enable", () => undefined),
        },
        metadata: { getWorkingDirectoryContext: this.#call("cwd", () => ({ gitRoot: "/repo" })) },
        model: { switchTo: this.#call("switch", () => ({ status: "applied" })) },
        name: { set: this.#call("name", () => undefined) },
        options: { update: this.#call("options", () => undefined) },
        permissions: {
          configure: this.#call("configure", () => ({ success: true })),
          folderTrust: { isTrusted: this.#call("trust", () => ({ trusted: this.trusted })) },
          setMode: this.#call("mode", ({ mode }) => ({ mode: this.managedMode ?? mode })),
        },
        plan: { readSqlTodos: this.#call("todos", () => ({ rows: this.todos })) },
        provider: { add: this.#call("provider.add", () => undefined) },
        tasks: {
          cancel: this.#call("task.cancel", () => ({ cancelled: true })),
          list: this.#call("tasks", async () => {
            // A held answer is still what was true when it was asked for.
            const { tasks } = this;
            await this.listing;
            return { tasks };
          }),
        },
      },
      send: this.#call("send", async (message) => {
        this.#sent += 1;
        const id = `sent-${String(this.#sent)}`;
        await this.onSend(message);
        return id;
      }),
      sessionId: "fake",
    };
  }
}

export const ambient = {
  continuationKey: "fake",
  kind: "ambient",
  privateStateRoot: "/state",
  providerHomeDirectory: undefined,
  store: { directory: "/home/.copilot", id: "fake" },
} as HarnessProviderState;
