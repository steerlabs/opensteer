import { personalResourceReadCeilingBytes } from "@opensteer/protocol/resources";
import { classifyClientFailure } from "../connections/operation-error.js";
import {
  HostApiErrorSchema,
  hostFeatureCapabilities,
  unsupportedHostFeature,
  expectedMutationSessionHeader,
  TranscriptFileContentSchema,
  transcriptFileContentMaxBytes,
  hostApi,
  type HostApiClient,
  type HostApiHandlers,
  type HostApiServerContext,
  type RpcCallOptions,
  type RpcDeclaration,
  type RpcInput,
  type RpcOutput,
} from "@opensteer/protocol";
import {
  apiVersionHeaders,
  everyHomeHas,
  type HostCapability,
  type ServedApiVersions,
} from "@opensteer/deployment-authority";
import { attachmentMaxBytes, opensteerMovedReason, presenceHeader } from "@opensteer/core";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { formatIssues } from "@opensteer/shared/validationIssues";
import { z } from "zod";
import {
  HostResponseDeadline,
  bufferedHostResponseTimeoutMs,
  hostResponseHeadersTimeoutMs,
  hostResponseStallTimeoutMs,
} from "../connections/host-response-deadline.js";
import {
  HostCapacityError,
  HostTransportError,
  isGatewayFailure,
} from "../connections/host-transport-error.js";

type Fetch = typeof globalThis.fetch;
type HostApiHandler<Name extends keyof typeof hostApi> = (
  payload: z.output<(typeof hostApi)[Name]["payload"]>,
  context: HostApiServerContext,
) => Promise<RpcOutput<(typeof hostApi)[Name]>>;

const responseEnvelopes = new Map(
  Object.entries(hostApi).map(([name, declaration]) => [
    name,
    z.discriminatedUnion("ok", [
      z.object({ data: declaration.success, ok: z.literal(true) }),
      z.object({ error: declaration.error, ok: z.literal(false) }),
    ]),
  ]),
);

export interface HttpHostApiClientOptions {
  readonly baseUrl: URL;
  /** Whether the Home advertises a capability; null or absent while that is unknown. */
  readonly supports?: (capability: HostCapability) => boolean | null;
  readonly personalVersion?: ServedApiVersions | number;
  readonly fetch: Fetch;
  /**
   * The fetch queues uploads and bounds each one's wait for headers from when
   * it is sent, so the client's own header clock doesn't count the queue.
   */
  readonly pacedUploads?: boolean;
  /** How long an answer may take is the caller's alone to say, with the call's signal. */
  readonly callerDeadline?: boolean;
  readonly assertResponseCurrent?: (response: Response) => void;
  readonly isResponseCurrent?: (source: Response | HostTransportError) => boolean;
  readonly onSignedOut?: () => void;
  readonly onAuthenticationRequired: (method: keyof typeof hostApi) => void;
  readonly onVersionMismatch?: () => void;
  /** The Host said Opensteer moved to another computer: read the account's list again. */
  readonly onMoved?: () => void;
}

const scopedReadLimits = {
  "personal.shell.get": 96 * 1024,
  "thread.snapshot.get": 1024 * 1024,
  "thread.items.page": 1024 * 1024,
  "node.items.page": 1024 * 1024,
  "transcript.item.get": 1024 * 1024,
  "thread.inputQueue.get": 96 * 1024,
  "thread.overlays.page": 16 * 1024,
  // A page, or one row too large to share a page, which travels alone up to the read ceiling.
  "resources.detail.get": personalResourceReadCeilingBytes,
  "tasks.page": 64 * 1024,
} satisfies Partial<Record<keyof typeof hostApi, number>>;
const personalReadLimit: Partial<Record<keyof typeof hostApi, number>> = scopedReadLimits;

const maximumRpcPayloadBytes = 1 * 1_024 * 1_024;

function authenticationRefusal<Declaration extends RpcDeclaration>(
  reason = "sign-in-required",
): RpcOutput<Declaration> {
  return rpcError(reason, "Sign in to continue.", false, "unauthorized");
}

function rpcError<Declaration extends RpcDeclaration>(
  reason: string,
  message: string,
  retryable: boolean,
  code: z.infer<typeof HostApiErrorSchema>["code"] = "internal",
): RpcOutput<Declaration> {
  return {
    error: HostApiErrorSchema.parse({ code, message, reason, retryable }),
    ok: false,
  } as RpcOutput<Declaration>;
}

function unsupported<Declaration extends RpcDeclaration>(): RpcOutput<Declaration> {
  const { reason, message, retryable, code } = unsupportedHostFeature;
  return rpcError(reason, message, retryable, code);
}

type Invoke = <Name extends keyof typeof hostApi>(
  name: Name,
  input: unknown,
  call: RpcCallOptions | undefined,
) => Promise<RpcOutput<(typeof hostApi)[Name]>>;
/** The declaration record is the member list, so a property the API does not
 * declare stays undefined rather than becoming a callable that 404s. */
function hostApiClientProxy(invoke: Invoke): HostApiClient {
  const client = new Proxy(
    {},
    {
      get: (target, property) => {
        if (Reflect.has(target, property)) return Reflect.get(target, property);
        if (typeof property !== "string" || !(property in hostApi)) return undefined;
        const name = property as keyof typeof hostApi;
        return (input: RpcInput<(typeof hostApi)[typeof name]>, call?: RpcCallOptions) =>
          invoke(name, input, call);
      },
    },
  ) as HostApiClient;
  return client;
}

const authenticationObservers = new WeakMap<HostApiClient, Set<() => void>>();
export function observeRpcAuthentication(client: HostApiClient, listener: () => void): () => void {
  const observers = authenticationObservers.get(client);
  observers?.add(listener);
  return () => {
    observers?.delete(listener);
  };
}
export function forwardRpcAuthentication(source: HostApiClient, wrapper: HostApiClient): void {
  const observers = authenticationObservers.get(source);
  if (observers) authenticationObservers.set(wrapper, observers);
}
/** Whether a request this client built is a call of `name`, for what carries it another way. */
export function isHostRpcCall(url: URL, name: keyof typeof hostApi): boolean {
  return url.pathname === `/v1/rpc/${name}`;
}

/** Encodes a typed GET Host RPC request through the one URL and version encoder. */
export function hostRpcGetRequest<Name extends keyof typeof hostApi>(
  baseUrl: URL,
  name: Name,
  input: RpcInput<(typeof hostApi)[Name]>,
  personalVersion?: number,
): { readonly url: URL; readonly headers: Record<string, string> } {
  const declaration = hostApi[name];
  if (declaration.method !== "GET") {
    throw new Error(`${name} is not a GET Host RPC method.`);
  }
  const payload = declaration.payload.parse(input);
  const url = new URL(`/v1/rpc/${name}`, baseUrl);
  url.searchParams.set("input", JSON.stringify(payload));
  return {
    headers: { accept: "application/json", ...apiVersionHeaders(personalVersion) },
    url,
  };
}

export function createHttpHostApiClient(options: HttpHostApiClientOptions): HostApiClient {
  const observers = new Set<() => void>();
  const observedOptions = {
    ...options,
    onAuthenticationRequired: (method: keyof typeof hostApi) => {
      options.onAuthenticationRequired(method);
      observers.forEach((listener) => listener());
    },
  };
  const client = hostApiClientProxy((name, input, call) =>
    request(observedOptions, name, input, call),
  );
  authenticationObservers.set(client, observers);
  return client;
}

export function createInMemoryHostApiClient(
  handlers: HostApiHandlers,
  context: HostApiServerContext,
): HostApiClient {
  return hostApiClientProxy((name, input, call) =>
    dispatchInMemory(handlers, context, name, input, call),
  );
}

async function dispatchInMemory<Name extends keyof typeof hostApi>(
  handlers: HostApiHandlers,
  context: HostApiServerContext,
  name: Name,
  input: unknown,
  call: RpcCallOptions | undefined,
): Promise<RpcOutput<(typeof hostApi)[Name]>> {
  const declaration = hostApi[name];
  try {
    const handler = handlers[name] as HostApiHandler<Name>;
    const payload = declaration.payload.parse(input) as z.output<(typeof hostApi)[Name]["payload"]>;
    const binaryBody = call?.body === undefined ? undefined : binaryChunks(call.body);
    const output = await handler(payload, {
      ...context,
      ...(call?.signal ? { signal: call.signal } : {}),
      ...(binaryBody ? { binaryBody } : {}),
    });
    if (!output.ok) return output as RpcOutput<(typeof hostApi)[Name]>;
    return {
      data: declaration.success.parse(output.data),
      ok: true,
    } as RpcOutput<(typeof hostApi)[Name]>;
  } catch (error) {
    // As the Host answers: input it cannot read is the caller's mistake, said
    // in a sentence rather than as the validator's report.
    return {
      error: HostApiErrorSchema.parse(
        error instanceof z.ZodError
          ? {
              code: "bad_request",
              message: `Request is invalid: ${formatIssues(error.issues)}`,
              reason: "invalid-request",
              retryable: false,
            }
          : {
              code: "internal",
              message: error instanceof Error ? error.message : "The mock Host failed.",
              retryable: false,
            },
      ),
      ok: false,
    } as RpcOutput<(typeof hostApi)[Name]>;
  }
}

async function request<Name extends keyof typeof hostApi>(
  options: HttpHostApiClientOptions,
  name: Name,
  input: unknown,
  call: RpcCallOptions | undefined,
): Promise<RpcOutput<(typeof hostApi)[Name]>> {
  const declaration = hostApi[name];
  const parsedPayload = declaration.payload.safeParse(input);
  if (!parsedPayload.success)
    return rpcError("invalid-payload", `Invalid input for ${name}.`, false);
  const payload = parsedPayload.data;
  const required =
    name === "commands.dispatch" && "type" in payload
      ? hostFeatureCapabilities[`command ${payload.type}`]
      : hostFeatureCapabilities[`rpc ${name}`];
  // Refuse here only what the Home is known to lack. Until its capabilities are read, the Home
  // answers for itself: a guess would hide a feature an up-to-date Home has.
  if (required && !everyHomeHas.has(required) && options.supports?.(required) === false)
    return unsupported();
  const serialized = JSON.stringify(payload);
  if (new TextEncoder().encode(serialized).byteLength > maximumRpcPayloadBytes)
    return rpcError("invalid-payload", `Input for ${name} exceeds the RPC byte limit.`, false);
  const url = new URL(`/v1/rpc/${name}`, options.baseUrl);
  if (declaration.method === "GET" || "binaryRequest" in declaration) {
    url.searchParams.set("input", serialized);
  }
  const deadline = new HostResponseDeadline(call?.signal, options.callerDeadline);
  const maximumBytes = declaration.stream
    ? name === "file.content"
      ? transcriptFileContentMaxBytes
      : attachmentMaxBytes
    : (options.personalVersion && personalReadLimit[name]) || 16 * 1_024 * 1_024;
  let headersTimeoutMs =
    // Opening or waking a tab may start its browser first.
    name === "commands.dispatch" &&
    "type" in payload &&
    (payload.type === "tab.open" || payload.type === "tab.activate")
      ? 25_000
      : "binaryRequest" in declaration
        ? options.pacedUploads
          ? null
          : bufferedHostResponseTimeoutMs(
              call?.body instanceof Uint8Array
                ? call.body.byteLength
                : (call?.body?.size ?? attachmentMaxBytes),
            )
        : hostResponseHeadersTimeoutMs;
  // A folder fork can wait for a three-minute wake and the local copy.
  if (
    name === "commands.dispatch" &&
    "type" in payload &&
    payload.type === "thread.fork" &&
    payload.withFiles
  )
    headersTimeoutMs = 240_000;
  const stallTimeoutMs = hostResponseStallTimeoutMs;
  let authenticationRequired = false;
  let answered = false;
  try {
    call?.signal?.throwIfAborted();
    if (headersTimeoutMs !== null) deadline.reset(headersTimeoutMs);
    const response = await deadline.wait(
      options.fetch(url, {
        ...(declaration.method === "POST"
          ? {
              body:
                "binaryRequest" in declaration
                  ? call?.body instanceof Uint8Array
                    ? new Blob([Uint8Array.from(call.body)])
                    : (call?.body ?? null)
                  : serialized,
            }
          : {}),
        credentials: "include",
        headers: {
          accept: declaration.stream ? "*/*" : "application/json",
          ...(call?.expectedSessionId
            ? { [expectedMutationSessionHeader]: call.expectedSessionId }
            : {}),
          ...(call?.presence && name === "commands.dispatch"
            ? { [presenceHeader]: call.presence }
            : {}),
          // Every rpc request states the versions this app speaks. It is sent from
          // here alone so no caller can reach a Host without having negotiated.
          ...apiVersionHeaders(options.personalVersion),
          ...(declaration.method === "POST"
            ? {
                "content-type":
                  "binaryRequest" in declaration ? "application/octet-stream" : "application/json",
              }
            : {}),
        },
        method: declaration.method,
        signal: deadline.controller.signal,
      }),
    );
    deadline.controller.signal.throwIfAborted();
    // The refusal is known from its status; a body that then stalls must not
    // turn a sign-in prompt into a transport error.
    if (response.status === 401) {
      authenticationRequired = true;
      if (options.isResponseCurrent?.(response) !== false) options.onAuthenticationRequired(name);
    }
    deadline.reset(response.body ? stallTimeoutMs : bufferedHostResponseTimeoutMs(maximumBytes));
    const bytes = await deadline.wait(
      readBoundedResponse(response, {
        maximumBytes,
        signal: deadline.controller.signal,
        onProgress: () => deadline.reset(stallTimeoutMs),
        sizeError: () => new HostTransportError("response-too-large"),
      }),
    );
    answered = true;
    if (declaration.stream && response.ok) {
      const modified = response.headers.get("last-modified");
      const metadata = TranscriptFileContentSchema.shape.metadata.parse({
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
        etag: response.headers.get("etag") ?? "missing",
        modifiedAt: modified ? new Date(modified).toISOString() : null,
        sizeBytes: Number(response.headers.get("x-opensteer-file-size") ?? bytes.byteLength),
        truncated: false,
      });
      options.assertResponseCurrent?.(response);
      call?.signal?.throwIfAborted();
      if (
        metadata.sizeBytes !== bytes.byteLength ||
        response.headers.get("x-opensteer-file-truncated") === "true"
      )
        throw new HostTransportError("unreachable");
      return {
        data: declaration.success.parse({
          bytes,
          metadata,
        }),
        ok: true,
      } as RpcOutput<(typeof hostApi)[Name]>;
    }
    let body: unknown = null;
    try {
      // Invalid UTF-8 is a broken answer, not text to repair into one.
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      // Neither decodes to an envelope; the status below says what kind of answer it was.
    }
    const parsed = responseEnvelopes.get(name)!.safeParse(body);
    options.assertResponseCurrent?.(response);
    call?.signal?.throwIfAborted();
    if (
      parsed.success &&
      (!authenticationRequired || (!parsed.data.ok && parsed.data.error.code === "unauthorized"))
    ) {
      if (!parsed.data.ok && parsed.data.error.reason === "unknown-method") return unsupported();
      if (
        name === "auth.signOut" &&
        parsed.data.ok &&
        options.isResponseCurrent?.(response) !== false
      )
        options.onSignedOut?.();
      if (
        !parsed.data.ok &&
        ["unsupported-version", "api-version-mismatch"].includes(parsed.data.error.reason ?? "")
      )
        options.onVersionMismatch?.();
      if (!parsed.data.ok && parsed.data.error.reason === opensteerMovedReason) options.onMoved?.();
      return parsed.data as RpcOutput<(typeof hostApi)[Name]>;
    }
    if (authenticationRequired) return authenticationRefusal();
    if (isGatewayFailure(response.status)) {
      const failure = new HostTransportError("unreachable");
      return rpcError("transport-unreachable", failure.message, failure.retryable);
    }
    // A Host from before this method answers its framework's plain 404.
    if (response.status === 404) return unsupported();
    return rpcError("invalid-response", "The Host returned an incompatible response.", false);
  } catch (caught) {
    const error = deadline.controller.signal.aborted ? deadline.controller.signal.reason : caught;
    // An abort is the caller's own decision, not a Host failure. The rejection
    // is a DOMException in a browser and a plain Error elsewhere, so the name
    // is the only portable evidence.
    if (call?.signal?.aborted) throw call.signal.reason ?? error;
    if (error instanceof Error && error.name === "AbortError") throw error;
    // A request the attachment moved out from under is cancelled too: as a
    // Host error it would read as a refusal, not as one to try again.
    if (error instanceof HostTransportError && classifyClientFailure(error).kind === "cancelled")
      throw error;
    if (
      authenticationRequired ||
      (error instanceof HostTransportError && error.failure.code === "unauthorized")
    ) {
      if (
        !authenticationRequired &&
        (!(error instanceof HostTransportError) || options.isResponseCurrent?.(error) !== false)
      )
        options.onAuthenticationRequired(name);
      return authenticationRefusal(
        error instanceof HostTransportError && error.failure.code === "unauthorized"
          ? error.failure.reason
          : undefined,
      );
    }
    if (error instanceof HostCapacityError)
      return rpcError("resource-exhausted", error.message, true, "resource_exhausted");
    if (
      !(error instanceof HostTransportError) &&
      !(error instanceof Error && error.name === "TimeoutError") &&
      (answered || error instanceof z.ZodError || error instanceof RangeError)
    ) {
      return rpcError("invalid-response", "The Host returned an incompatible response.", false);
    }
    const failure =
      error instanceof HostTransportError
        ? error
        : new HostTransportError(
            error instanceof Error && error.name === "TimeoutError" ? "timed-out" : "unreachable",
            { cause: error },
          );
    const observed = classifyClientFailure(failure);
    const code = HostApiErrorSchema.shape.code.safeParse(observed.code);
    return {
      ok: false,
      error: HostApiErrorSchema.parse({
        code: code.success ? code.data : "internal",
        message: failure.message,
        reason:
          observed.provenance === "transport" && !observed.reason.startsWith("transport-")
            ? `transport-${observed.reason}`
            : observed.reason,
        retryable: observed.retryable,
        provenance: observed.provenance,
      }),
    } as RpcOutput<(typeof hostApi)[Name]>;
  } finally {
    deadline.dispose();
  }
}

async function* binaryChunks(body: Blob | Uint8Array): AsyncIterable<Uint8Array> {
  if (body instanceof Uint8Array) {
    yield body;
    return;
  }
  const reader = body.stream().getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}
