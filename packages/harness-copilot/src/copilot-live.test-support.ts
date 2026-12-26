import {
  backgroundWakeCause,
  createId,
  ModelSelectionSchema,
  type RunId,
  type ThreadAccessMode,
  type UserId,
} from "@opensteer/core";
import type {
  HarnessBackgroundEvent,
  HarnessEvent,
  HarnessInput,
  HarnessRunInput,
  HarnessSession,
  HarnessSessionContext,
  ResolvedAttachment,
} from "@opensteer/harness";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface ChatMessage {
  readonly content?: unknown;
  readonly role: string;
}
interface Chat {
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly { readonly function: { readonly name: string } }[];
}
export type Reply =
  /** `endless` says its text and then goes on without another word until it is stopped. */
  | { readonly endless?: true; readonly text: string }
  | { readonly args: Record<string, unknown>; readonly tool: string };

export type Script = (chat: Chat, call: number) => Promise<Reply> | Reply;

async function body(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** An OpenAI-compatible model whose every answer the test writes. */
export async function localModel(script: Script) {
  const chats: Chat[] = [];
  const keys: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chat = JSON.parse((await body(request)) || "{}") as Chat;
      keys.push(request.headers.authorization);
      const call = chats.push(chat) - 1;
      const reply = await script(chat, call);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: unknown, finish: string | null = null) =>
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta, finish_reason: finish, index: 0 }],
            created: 1,
            id: `chat-${String(call)}`,
            model: "local",
            object: "chat.completion.chunk",
            ...(finish
              ? { usage: { completion_tokens: 5, prompt_tokens: 10, total_tokens: 15 } }
              : {}),
          })}\n\n`,
        );
      if ("tool" in reply) {
        send({
          role: "assistant",
          tool_calls: [
            {
              function: { arguments: JSON.stringify(reply.args), name: reply.tool },
              id: `call_${String(call)}`,
              index: 0,
              type: "function",
            },
          ],
        });
        send({}, "tool_calls");
      } else {
        for (const word of reply.text.split(/(?<= )/u)) send({ content: word, role: "assistant" });
        if (reply.endless) return;
        send({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    })().catch(() => response.destroy());
  });
  return { chats, keys, server, url: `${await listen(server)}/v1` };
}

/** Opensteer's own tools as the Runner serves them: one `echo` behind the Run's token. */
async function opensteerTools(token: string) {
  const calls: unknown[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      const message = JSON.parse(await body(request)) as {
        id?: number;
        method: string;
        params?: { arguments?: unknown; protocolVersion?: string };
      };
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              capabilities: { tools: {} },
              protocolVersion: message.params?.protocolVersion,
              serverInfo: { name: "opensteer", version: "1" },
            }
          : message.method === "tools/list"
            ? { tools: [{ description: "Echo", inputSchema: { type: "object" }, name: "echo" }] }
            : message.method === "tools/call"
              ? { content: [{ text: "echoed by Opensteer", type: "text" }] }
              : {};
      if (message.method === "tools/call") calls.push(message.params?.arguments);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: message.id, jsonrpc: "2.0", result }));
    })().catch(() => response.destroy());
  });
  return { calls, server, url: `${await listen(server)}/mcp` };
}

/** Every test unpacks the same CLI, so they share where it goes. */
const cache = join(tmpdir(), "opensteer-copilot-live-cache");

export interface CopilotWorld extends AsyncDisposable {
  readonly background: HarnessBackgroundEvent[];
  readonly context: (
    overrides?: Partial<HarnessSessionContext>,
  ) => HarnessSessionContext & { readonly abort: () => void };
  readonly environment: Readonly<Record<string, string>>;
  readonly model: Awaited<ReturnType<typeof localModel>>;
  readonly root: string;
  readonly tools: Awaited<ReturnType<typeof opensteerTools>>;
  readonly workspace: string;
}

/** A computer with no GitHub sign-in whose Copilot runs on the person's own local model. */
export async function copilotWorld(
  script: Script,
  accessMode: ThreadAccessMode = "approval-required",
): Promise<CopilotWorld> {
  const root = await mkdtemp(join(tmpdir(), "opensteer-copilot-live-"));
  const home = join(root, "copilot");
  const workspace = join(root, "work");
  await Promise.all(
    [home, workspace, join(root, "home"), join(root, "state"), cache].map((path) =>
      mkdir(path, { recursive: true }),
    ),
  );
  const model = await localModel(script);
  const token = "live-opensteer-token";
  const tools = await opensteerTools(token);
  await writeFile(
    join(home, "providers.json"),
    JSON.stringify({
      models: [{ id: "fixture", maxPromptTokens: 100_000, name: "Fixture", provider: "local" }],
      providers: [
        {
          apiKey: "live-model-key",
          baseUrl: model.url,
          name: "local",
          type: "openai",
          wireApi: "completions",
        },
      ],
    }),
  );
  const environment = {
    COPILOT_CACHE_HOME: cache,
    COPILOT_HOME: home,
    // A GitHub token in the environment must never become the account Copilot runs on.
    GH_TOKEN: "gho_must_not_reach_copilot",
    HOME: join(root, "home"),
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
  };
  const background: HarnessBackgroundEvent[] = [];
  const threadId = createId("thread");
  const context: CopilotWorld["context"] = (overrides) => {
    const controller = new AbortController();
    return {
      abort: () => controller.abort(),
      accessMode,
      agentTools: {
        instructions: "",
        skills: [],
        token,
        tools: ["echo"],
        toolsRevision: "1",
        url: tools.url,
      } as unknown as HarnessSessionContext["agentTools"],
      commandEnvironment: {},
      environment,
      environmentId: createId("environment"),
      harnessInstanceId: createId("harnessInstance"),
      history: [],
      historyWindow: { hasEarlier: false } as HarnessSessionContext["historyWindow"],
      instructions: "OPENSTEER-INSTRUCTIONS",
      machineAccessNotice: "",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "local/fixture",
        options: {},
        providerId: "github-copilot",
      }),
      onBackgroundWork: (event) => background.push(event),
      personLineage: true,
      personalContext: true,
      platformGuide: "OPENSTEER-GUIDE",
      providerState: {
        continuationKey: "live",
        kind: "ambient",
        privateStateRoot: join(root, "state"),
        providerHomeDirectory: undefined,
        store: { directory: home, id: "live" },
      } as HarnessSessionContext["providerState"],
      signal: controller.signal,
      skills: undefined,
      threadId,
      threadStateDirectory: join(root, "state"),
      workspacePath: workspace,
      wrapProcessLaunch: (launch) => launch,
      writableRoots: [workspace],
      ...overrides,
    };
  };
  return {
    background,
    context,
    environment,
    model,
    root,
    tools,
    workspace,
    async [Symbol.asyncDispose]() {
      for (const server of [model.server, tools.server]) {
        server.closeAllConnections();
        server.close();
      }
      await rm(root, { force: true, maxRetries: 10, recursive: true, retryDelay: 100 });
    },
  };
}

const userId = createId("user") as UserId;

export function humanInput(text: string, image?: ResolvedAttachment): HarnessInput {
  return {
    author: { displayName: "Ada", kind: "human", userId },
    content: [
      ...(text ? [{ text, type: "text" as const }] : []),
      ...(image
        ? [
            {
              artifactId: image.attachment.id,
              mediaType: image.attachment.mediaType,
              name: image.attachment.name,
              type: "artifact" as const,
            },
          ]
        : []),
    ],
    createdAt: new Date().toISOString(),
    kind: "message",
    messageId: createId("message"),
  } as unknown as HarnessInput;
}

/** The input the Home queues when work left running ends. */
export function wakeInput(wakeId: string): HarnessInput {
  return {
    ...humanInput("Background work finished"),
    author: { cause: backgroundWakeCause, kind: "platform", referenceId: wakeId },
  } as unknown as HarnessInput;
}

export function runInput(
  inputs: readonly HarnessInput[],
  overrides: Partial<HarnessRunInput> = {},
): HarnessRunInput {
  return {
    context: {
      assignment: null,
      startedAt: new Date().toISOString(),
      threadState: { previousAssignment: null, previousRun: null },
    } as HarnessRunInput["context"],
    environment: {},
    inputs,
    reports: { messages: [], omittedCount: 0, throughSequence: null } as HarnessRunInput["reports"],
    requestedBy: userId,
    runId: createId("run") as RunId,
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** Everything a session publishes, with a way to wait for the event a test is about. */
export function record(session: HarnessSession) {
  const events: HarnessEvent[] = [];
  let changed = Promise.withResolvers<void>();
  void (async () => {
    for await (const event of session.events) {
      events.push(event);
      changed.resolve();
      changed = Promise.withResolvers();
    }
  })();
  type EventOf<Type extends HarnessEvent["type"]> = Extract<HarnessEvent, { type: Type }>;
  const all = <Type extends HarnessEvent["type"]>(type: Type) =>
    events.filter((event): event is EventOf<Type> => event.type === type);
  return {
    all,
    events,
    said: () =>
      all("assistant.message").flatMap(({ data }) =>
        data.content.flatMap((part) => (part.type === "text" ? [part.text.trim()] : [])),
      ),
    async until<Type extends HarnessEvent["type"]>(
      type: Type,
      matches: (event: EventOf<Type>) => boolean = () => true,
    ): Promise<EventOf<Type>> {
      const deadline = AbortSignal.timeout(30_000);
      const expired = new Promise<void>((resolve) =>
        deadline.addEventListener("abort", () => resolve(), { once: true }),
      );
      for (;;) {
        const found = all(type).find(matches);
        if (found) return found;
        if (deadline.aborted)
          throw new Error(
            `No ${type}. Saw: ${events.map((event) => JSON.stringify(event).slice(0, 200)).join("\n")}`,
          );
        await Promise.race([changed.promise, expired]);
      }
    },
  };
}
