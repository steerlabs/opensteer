import { heldToolCallTimeoutMs } from "@opensteer/core";
import type { ProviderProtocolLogger } from "@opensteer/harness";
import { debuglog } from "node:util";
import { z } from "zod";
import { OpencodeProtocolError } from "./failures.js";
import { requestJson, type OpencodeHttpOptions } from "./http.js";
import {
  credential,
  dictionary,
  fillCompactionRecent,
  form,
  historyMessage,
  inbox,
  job,
  modelInfo,
  parseHistoryPage,
  parseOpencode,
  permissionRequest,
  sessionInfo,
  type HistoryMessage,
  type ModelRef,
  type SkippedHistoryItem,
} from "./protocol.js";
import type { OpencodePermissionRule } from "./configuration.js";

const debug = debuglog("opensteer:opencode");

const data = <T extends z.ZodType>(value: T) =>
  z.looseObject({ data: value }).transform((result): z.output<T> => result.data as z.output<T>);
const success = z.undefined();
const path = (id: string) => `/session/${encodeURIComponent(id)}`;
const idString = z.looseObject({ id: z.string() });
export const requestReplyTimeoutMs = 10_000;

export interface Prompt {
  readonly id: string;
  readonly text: string;
  readonly files?: readonly { readonly uri: string; readonly name?: string }[];
  readonly delivery?: "steer" | "queue";
}

export interface OpencodeRemoteMcpConfig {
  readonly type: "remote";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly oauth?: false;
  readonly codemode?: false;
  readonly timeout?: {
    readonly startup?: number;
    readonly catalog?: number;
    readonly execution?: number;
  };
}

export type OpencodeFormAnswer = string | string[] | number | boolean;
type Query = Record<string, string | number | boolean | undefined>;

export interface OpencodeApiLimits {
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly protocolLogger?: ProviderProtocolLogger;
  readonly onSkippedHistoryItem?: (item: SkippedHistoryItem) => void;
}

export class OpencodeApi {
  private readonly connection: OpencodeHttpOptions;
  readonly directory: string | undefined;
  private readonly limits: OpencodeApiLimits | undefined;

  constructor(connection: OpencodeHttpOptions, directory?: string, limits?: OpencodeApiLimits) {
    this.connection = connection;
    this.directory = directory;
    this.limits = limits;
  }

  withSignal(signal: AbortSignal): OpencodeApi {
    return new OpencodeApi(
      {
        ...this.connection,
        signal: this.connection.signal ? AbortSignal.any([signal, this.connection.signal]) : signal,
      },
      this.directory,
      this.limits,
    );
  }

  withProtocolLogger(protocolLogger: ProviderProtocolLogger): OpencodeApi {
    return new OpencodeApi(this.connection, this.directory, {
      ...this.limits,
      protocolLogger,
    });
  }

  async #requestRaw(
    method: string,
    route: string,
    body?: unknown,
    query?: Query,
    timeoutMs?: number,
    headerTimeoutMs?: number,
  ): Promise<unknown> {
    const url = new URL(`/api${route}`, this.connection.baseUrl);
    if (this.directory) url.searchParams.set("location[directory]", this.directory);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    if (method !== "GET") {
      this.limits?.protocolLogger?.logOutgoing(`${method} ${route}`, {
        ...(query ? { query } : {}),
        // The credential body contains the provider key, which the logger may not know.
        ...(body !== undefined && route !== "/credential" ? { body } : {}),
      });
    }
    return requestJson(this.connection, method, url.href, {
      body,
      timeoutMs: timeoutMs ?? this.limits?.requestTimeoutMs,
      headerTimeoutMs,
      maxBytes: this.limits?.maxResponseBytes,
    });
  }

  async #call<T>(
    method: string,
    route: string,
    schema: z.ZodType<T>,
    body?: unknown,
    query?: Query,
    timeoutMs?: number,
    headerTimeoutMs?: number,
  ): Promise<T> {
    const response = await this.#requestRaw(method, route, body, query, timeoutMs, headerTimeoutMs);
    return parseOpencode(schema, response, `${method} ${route}`);
  }

  info() {
    return this.#call("GET", "/info", z.looseObject({ version: z.string() }));
  }
  models() {
    return this.#call("GET", "/model", data(z.array(modelInfo)));
  }
  defaultModel() {
    return this.#call("GET", "/model/default", data(modelInfo.nullable()));
  }
  config() {
    return this.#call(
      "GET",
      "/config",
      z.array(
        z.looseObject({
          type: z.string(),
          path: z.string().optional(),
          info: dictionary.optional(),
        }),
      ),
    );
  }
  commands() {
    return this.#call("GET", "/command", data(z.array(dictionary)));
  }
  compact(sessionId: string, id: string) {
    return this.#call("POST", path(sessionId) + "/compact", z.unknown(), { id });
  }
  command(sessionId: string, name: string, text: string) {
    return this.#call(
      "POST",
      path(sessionId) + "/command",
      z.unknown(),
      { name, text },
      undefined,
      heldToolCallTimeoutMs,
    );
  }
  removeShell(id: string) {
    return this.#call("DELETE", "/shell/" + encodeURIComponent(id), z.unknown());
  }
  shellOutput(id: string, cursor: number) {
    return this.#call(
      "GET",
      "/shell/" + encodeURIComponent(id) + "/output",
      data(
        z.looseObject({
          output: z.string(),
          cursor: z.number().int().nonnegative(),
          size: z.number().int().nonnegative(),
        }),
      ),
      undefined,
      { cursor, limit: 65536 },
    );
  }
  skills() {
    return this.#call("GET", "/skill", data(z.array(dictionary)));
  }
  mcp() {
    return this.#call(
      "GET",
      "/mcp",
      data(
        z.array(
          z.looseObject({
            integrationID: z.string().optional(),
            name: z.string(),
            status: z.looseObject({ error: z.string().optional(), status: z.string() }),
          }),
        ),
      ),
    );
  }
  connectMcp(server: string) {
    return this.#call(
      "POST",
      `/experimental/mcp/${encodeURIComponent(server)}/connect`,
      success,
      undefined,
      undefined,
      requestReplyTimeoutMs,
    );
  }
  integration(id: string) {
    return this.#call(
      "GET",
      `/integration/${encodeURIComponent(id)}`,
      data(
        z.looseObject({
          methods: z.array(z.looseObject({ id: z.string().optional(), type: z.string() })),
        }),
      ),
    );
  }
  startOauth(integrationID: string, methodID: string) {
    return this.#call(
      "POST",
      `/integration/${encodeURIComponent(integrationID)}/connect/oauth`,
      data(z.looseObject({ attemptID: z.string(), url: z.string() })),
      { methodID },
      undefined,
      requestReplyTimeoutMs,
    );
  }
  oauthAttempt(integrationID: string, attemptID: string) {
    return this.#call(
      "GET",
      `/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`,
      data(z.looseObject({ status: z.string() })),
    );
  }
  addMcp(server: string, config: OpencodeRemoteMcpConfig) {
    return this.#call(
      "PUT",
      `/experimental/mcp/${encodeURIComponent(server)}`,
      success,
      { config },
      undefined,
      requestReplyTimeoutMs,
    );
  }
  removeMcp(server: string) {
    return this.#call(
      "DELETE",
      `/experimental/mcp/${encodeURIComponent(server)}`,
      success,
      undefined,
      undefined,
      requestReplyTimeoutMs,
    );
  }

  credentials() {
    return this.#call("GET", "/credential", data(z.array(credential)));
  }
  createCredential(integrationID: string, key: string) {
    return this.#call("POST", "/credential", data(credential), {
      integrationID,
      value: { type: "key", key },
    });
  }
  deleteCredential(id: string) {
    return this.#call("DELETE", `/credential/${encodeURIComponent(id)}`, success);
  }
  activateCredential(id: string) {
    return this.#call("POST", `/credential/${encodeURIComponent(id)}/activate`, success);
  }

  createSession(model: ModelRef, permissions: readonly OpencodePermissionRule[]) {
    return this.#call("POST", "/session", data(sessionInfo), {
      model,
      permissions,
      ...(this.directory ? { location: { directory: this.directory } } : {}),
    });
  }
  session(id: string) {
    return this.#call("GET", path(id), data(sessionInfo));
  }
  deleteSession(id: string) {
    return this.#call("DELETE", path(id), success);
  }
  children(id: string) {
    return this.#call("GET", "/session", data(z.array(sessionInfo)), undefined, { parentID: id });
  }
  updateSession(
    id: string,
    body: {
      permissions?: readonly OpencodePermissionRule[];
      title?: string;
      archived?: boolean;
      metadata?: Record<string, unknown>;
    },
  ) {
    return this.#call("PATCH", path(id), success, body);
  }
  activeSessions() {
    return this.#call(
      "GET",
      "/session/active",
      data(z.record(z.string(), z.looseObject({ type: z.string() }))),
    );
  }
  selectModel(id: string, model: ModelRef) {
    return this.#call("POST", `${path(id)}/model`, success, { model });
  }
  prompt(id: string, input: Prompt) {
    return this.#call(
      "POST",
      `${path(id)}/prompt`,
      z.unknown(),
      input,
      undefined,
      requestReplyTimeoutMs,
    );
  }
  inbox(id: string) {
    return this.#call("GET", `${path(id)}/inbox`, data(z.array(inbox)));
  }
  cancelInbox(id: string, item: string) {
    return this.#call(
      "DELETE",
      `${path(id)}/inbox/${encodeURIComponent(item)}`,
      success,
      undefined,
      undefined,
      requestReplyTimeoutMs,
    );
  }
  interrupt(id: string, resume?: boolean) {
    return this.#call(
      "POST",
      `${path(id)}/interrupt`,
      z.looseObject({ interrupted: z.boolean() }),
      undefined,
      { resume },
      requestReplyTimeoutMs,
    );
  }
  environment(id: string, variables: Readonly<Record<string, string>>) {
    return this.#call("PUT", `${path(id)}/environment`, success, { variables });
  }
  instructions(id: string) {
    return this.#call(
      "GET",
      `/experimental${path(id)}/instructions/entries`,
      data(z.array(dictionary)),
    );
  }
  setInstructions(id: string, key: string, value: string) {
    return this.#call(
      "PUT",
      `/experimental${path(id)}/instructions/entries/${encodeURIComponent(key)}`,
      success,
      { value },
    );
  }
  deleteInstructions(id: string, key: string) {
    return this.#call(
      "DELETE",
      `/experimental${path(id)}/instructions/entries/${encodeURIComponent(key)}`,
      success,
    );
  }

  async messages(id: string, cursor?: string, limit = 50) {
    const raw = await this.#requestRaw("GET", `${path(id)}/message`, undefined, {
      limit,
      ...(cursor === undefined ? { order: "desc" } : { cursor }),
    });
    return parseHistoryPage(raw, (skipped) => {
      this.limits?.onSkippedHistoryItem?.(skipped);
      this.limits?.protocolLogger?.logMeta("history.item_skipped", {
        sessionId: id,
        ...skipped,
      });
      debug("Skipped unparseable OpenCode history item %o", { sessionId: id, ...skipped });
    });
  }
  async message(id: string, messageId: string): Promise<HistoryMessage> {
    const raw = await this.#requestRaw(
      "GET",
      `${path(id)}/message/${encodeURIComponent(messageId)}`,
    );
    const wrapped = parseOpencode(data(z.unknown()), raw, `GET ${path(id)}/message/${messageId}`);
    return parseOpencode(
      historyMessage,
      fillCompactionRecent(wrapped),
      `GET ${path(id)}/message/${messageId}`,
    );
  }
  async *paginateMessages(id: string): AsyncIterable<HistoryMessage> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.messages(id, cursor);
      yield* page.data;
      cursor = page.cursor.next ?? undefined;
      if (cursor && seen.has(cursor))
        throw new OpencodeProtocolError("OpenCode returned a repeated history cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
  }

  permissions(id: string) {
    return this.#call("GET", `${path(id)}/permission`, data(z.array(permissionRequest)));
  }
  replyPermission(
    id: string,
    request: string,
    body: { decision: "once" | "reject"; message?: string },
  ) {
    return this.#call(
      "POST",
      `${path(id)}/permission/${encodeURIComponent(request)}/reply`,
      success,
      body,
      undefined,
      requestReplyTimeoutMs,
    );
  }
  savedPermissions() {
    return this.#call("GET", "/permission/saved", data(z.array(idString)));
  }
  deleteSavedPermission(id: string) {
    return this.#call("DELETE", `/permission/saved/${encodeURIComponent(id)}`, success);
  }
  forms(id: string) {
    return this.#call("GET", `${path(id)}/form`, data(z.array(form)));
  }
  replyForm(id: string, formId: string, answer: Record<string, OpencodeFormAnswer>) {
    return this.#call(
      "POST",
      `${path(id)}/form/${encodeURIComponent(formId)}/reply`,
      z.unknown(),
      { answer },
      undefined,
      requestReplyTimeoutMs,
    );
  }
  dismissForm(id: string, formId: string, message: string) {
    return this.#call(
      "DELETE",
      `${path(id)}/form/${encodeURIComponent(formId)}`,
      success,
      undefined,
      { message },
      requestReplyTimeoutMs,
    );
  }
  jobs(sessionID: string, kind?: string, descendants?: boolean) {
    return this.#call("GET", "/experimental/job", data(z.array(job)), undefined, {
      sessionID,
      kind,
      descendants,
    });
  }
  cancelJob(id: string) {
    return this.#call(
      "POST",
      `/experimental/job/${encodeURIComponent(id)}/cancel`,
      success,
      undefined,
      undefined,
      requestReplyTimeoutMs,
    );
  }

  generateText(prompt: string, model?: ModelRef, timeoutMs = 60_000) {
    return this.#call(
      "POST",
      "/experimental/generate/text",
      data(z.looseObject({ text: z.string() })),
      { prompt, model },
      undefined,
      timeoutMs,
      timeoutMs,
    );
  }
}
