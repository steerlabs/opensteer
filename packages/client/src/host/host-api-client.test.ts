import { describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { bufferedHostResponseTimeoutMs } from "../connections/host-response-deadline.js";
import { HostCapacityError } from "../connections/host-transport-error.js";
import { classifyClientFailure } from "../connections/operation-error.js";
import { createHttpHostApiClient } from "./host-api-client.js";
import { unwrapRpcResult } from "./host-session-client.js";

describe("HTTP Host rpc response parsing", () => {
  it("strips additive fields from the response envelope and its data", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              futureDataField: "ignored",
              url: "com.opensteer.mobile:/oauth/host-callback?code=ready",
            },
            futureEnvelopeField: "ignored",
            ok: true,
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch,
      onAuthenticationRequired: vi.fn(),
    });

    await expect(
      client["auth.native.complete"]({ accept: true, oauthQuery: "client_id=opensteer-mobile" }),
    ).resolves.toEqual({
      data: { url: "com.opensteer.mobile:/oauth/host-callback?code=ready" },
      ok: true,
    });
  });

  it("strips additive fields from error envelopes", async () => {
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "forbidden",
              futureErrorField: "ignored",
              message: "Not available here.",
              retryable: false,
            },
            futureEnvelopeField: "ignored",
            ok: false,
          }),
          { status: 403 },
        ),
      onAuthenticationRequired: vi.fn(),
    });

    await expect(client["auth.config"]({})).resolves.toEqual({
      error: { code: "forbidden", message: "Not available here.", retryable: false },
      ok: false,
    });
  });

  it("tells the app when a Host says Opensteer moved to another computer", async () => {
    const onMoved = vi.fn();
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "conflict",
              message: "Opensteer moved to another computer.",
              reason: "opensteer-moved",
              retryable: false,
            },
            ok: false,
          }),
          { status: 409 },
        ),
      onAuthenticationRequired: vi.fn(),
      onMoved,
    });

    await expect(client["auth.config"]({})).resolves.toMatchObject({ ok: false });
    expect(onMoved).toHaveBeenCalledTimes(1);
  });

  it("tells a method an older Host lacks apart from a broken answer", async () => {
    const answering = (body: string, status: number) =>
      createHttpHostApiClient({
        baseUrl: new URL("https://opensteer.example"),
        fetch: async () => new Response(body, { status }),
        onAuthenticationRequired: vi.fn(),
      });
    // Fastify's own answer for a route it doesn't have.
    const missing = JSON.stringify({
      message: "Route not found",
      error: "Not Found",
      statusCode: 404,
    });
    await expect(answering(missing, 404)["auth.config"]({})).resolves.toMatchObject({
      ok: false,
      error: { code: "not_found", reason: "unsupported" },
    });
    await expect(answering("<html>", 500)["auth.config"]({})).resolves.toMatchObject({
      ok: false,
      error: { code: "internal", reason: "invalid-response", retryable: false },
    });
  });

  it("reads a gateway's page for an unreachable Host as the Host being out of reach", async () => {
    // Connect's tunnel answers 530 while the computer sleeps; a proxy answers 502-504.
    for (const status of [502, 503, 504, 530]) {
      const client = createHttpHostApiClient({
        baseUrl: new URL("https://opensteer.example"),
        fetch: async () => new Response("<html>Cloudflare Tunnel error</html>", { status }),
        onAuthenticationRequired: vi.fn(),
      });
      await expect(client["auth.config"]({})).resolves.toMatchObject({
        ok: false,
        error: { reason: "transport-unreachable", retryable: true },
      });
    }
  });

  it("tells a connection lost mid-answer apart from a complete answer it can't read", async () => {
    const answering = (response: () => Response) =>
      createHttpHostApiClient({
        baseUrl: new URL("https://opensteer.example"),
        fetch: async () => response(),
        onAuthenticationRequired: vi.fn(),
      })["auth.config"]({});
    const cut = () =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new TextEncoder().encode('{"ok":')),
          pull: (controller) => controller.error(new TypeError("network error")),
        }),
      );
    await expect(answering(cut)).resolves.toMatchObject({
      ok: false,
      error: { reason: "transport-unreachable", retryable: true },
    });
    const misshapen = () => Response.json({ data: { unexpected: true }, ok: true });
    const notJson = () => new Response("<html>sign in</html>", { status: 200 });
    // A refusal envelope but for one invalid UTF-8 byte, which a lenient decode would repair.
    const notUtf8 = () =>
      new Response(
        Uint8Array.from([
          ...new TextEncoder().encode(
            '{"ok":false,"error":{"code":"conflict","retryable":false,"message":"no',
          ),
          0xff,
          ...new TextEncoder().encode('"}}'),
        ]),
        { status: 409 },
      );
    for (const response of [misshapen, notJson, notUtf8])
      await expect(answering(response)).resolves.toMatchObject({
        ok: false,
        error: { code: "internal", reason: "invalid-response", retryable: false },
      });
  });
});

describe("bounded Host rpc requests", () => {
  it("sends a percent-expanded search in a JSON body", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        { error: { code: "forbidden", message: "No access.", retryable: false }, ok: false },
        { status: 403 },
      ),
    );
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch,
      onAuthenticationRequired: vi.fn(),
    });
    await client["thread.messages.list"]({ threadId: createId("thread"), query: "界".repeat(256) });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(new URL(url.toString()).search).toBe("");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({ "content-type": "application/json" });
    expect(JSON.parse(String(init?.body)).query).toHaveLength(256);
  });

  it("refuses invalid payload before fetch with an operation-local error", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch,
      onAuthenticationRequired: vi.fn(),
    });
    const result = await client["thread.messages.list"]({
      threadId: createId("thread"),
      query: "a".repeat(257),
    });
    expect(result).toMatchObject({
      ok: false,
      error: { reason: "invalid-payload", retryable: false },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns a request no answer came back for as a per-call transport error", async () => {
    for (const rejection of [
      new TypeError("Failed to fetch"),
      new Error("IPC schema refused this request"),
    ]) {
      const client = createHttpHostApiClient({
        baseUrl: new URL("https://opensteer.example"),
        fetch: async () => {
          throw rejection;
        },
        onAuthenticationRequired: vi.fn(),
      });
      const result = await client["auth.config"]({});
      expect(result).toMatchObject({
        ok: false,
        error: { reason: "transport-unreachable", retryable: true },
      });
    }
  });

  it("reads this client's own full request pool as busy, not as an unreachable Host", async () => {
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch: async () => {
        throw new HostCapacityError("The Host request limit is full.");
      },
      onAuthenticationRequired: vi.fn(),
    });
    await expect(client["auth.config"]({})).resolves.toMatchObject({
      ok: false,
      error: { code: "resource_exhausted", retryable: true },
    });
  });

  it("preserves a response size refusal as a protocol failure through RPC", async () => {
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch: async () =>
        new Response("{}", { headers: { "content-length": String(17 * 1024 * 1024) } }),
      onAuthenticationRequired: vi.fn(),
    });
    const reply = await client["auth.config"]({});
    try {
      unwrapRpcResult(reply);
    } catch (error) {
      expect(classifyClientFailure(error)).toMatchObject({
        kind: "protocol",
        reason: "response-too-large",
        retryable: false,
      });
    }
    expect(reply.ok).toBe(false);
  });

  it("preserves a Host operation refusal without treating it as network loss", async () => {
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch: async () =>
        Response.json(
          { error: { code: "internal", message: "Failed operation.", retryable: true }, ok: false },
          { status: 503 },
        ),
      onAuthenticationRequired: vi.fn(),
    });
    const result = await client["auth.config"]({});
    expect(result).toEqual({
      error: { code: "internal", message: "Failed operation.", retryable: true },
      ok: false,
    });
    // The Host's own word on retrying reaches the error a surface reads.
    expect(() => unwrapRpcResult(result)).toThrow(expect.objectContaining({ retryable: true }));
  });
});

describe("Host RPC slow-link deadlines", () => {
  const answer = JSON.stringify({
    ok: false,
    error: { code: "forbidden", message: "No access.", retryable: false },
  });
  function setup(fetch: typeof globalThis.fetch) {
    const onAuthenticationRequired = vi.fn();
    return {
      client: createHttpHostApiClient({
        supports: (capability) => capability === "thread-titles-v1",
        baseUrl: new URL("https://host.example"),
        fetch,
        onAuthenticationRequired,
      }),
      onAuthenticationRequired,
    };
  }

  it("leaves how long an answer may take to a caller that says it knows", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      );
      const caller = new AbortController();
      let settled = false;
      const pending = createHttpHostApiClient({
        baseUrl: new URL("https://host.test"),
        callerDeadline: true,
        fetch,
        onAuthenticationRequired: () => undefined,
      })
        ["auth.setup.claim"](
          { kind: "local-machine-owner", token: "a".repeat(43) },
          { signal: caller.signal },
        )
        .finally(() => (settled = true));
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(settled).toBe(false);
      caller.abort(new Error("The caller's time is over."));
      await expect(pending).rejects.toThrow("The caller's time is over.");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts stalled headers as a retryable operation error without replaying a POST", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
        signal = init?.signal;
        return new Promise(() => {});
      });
      const { client, onAuthenticationRequired } = setup(fetch);
      const pending = client["commands.dispatch"]({
        type: "thread.rename",
        threadId: createId("thread"),
        title: "Renamed",
        idempotencyKey: "retained-rename-key",
      });
      await vi.advanceTimersByTimeAsync(44_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(signal?.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({
        ok: false,
        error: { reason: "transport-timed-out", retryable: true },
      });
      expect(onAuthenticationRequired).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "reads steady bytes beyond 30 seconds; stalled midway: %s",
    async (stall) => {
      vi.useFakeTimers();
      try {
        let stream!: ReadableStreamDefaultController<Uint8Array>;
        let signal: AbortSignal | null | undefined;
        const cancel = vi.fn();
        const { client, onAuthenticationRequired } = setup(async (_url, init) => {
          signal = init?.signal;
          return new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
              },
              cancel,
            }),
          );
        });
        const pending = client["auth.config"]({});
        await vi.advanceTimersByTimeAsync(0);
        for (const part of [answer.slice(0, 20), answer.slice(20, 40), answer.slice(40)]) {
          await vi.advanceTimersByTimeAsync(19_000);
          stream.enqueue(new TextEncoder().encode(part));
          await vi.advanceTimersByTimeAsync(0);
          if (stall) break;
        }
        if (stall) {
          await vi.advanceTimersByTimeAsync(20_000);
          await expect(pending).resolves.toMatchObject({
            ok: false,
            error: { reason: "transport-timed-out", retryable: true },
          });
          expect(signal?.aborted).toBe(true);
          expect(cancel).toHaveBeenCalled();
        } else {
          stream.close();
          await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "forbidden" } });
        }
        expect(onAuthenticationRequired).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("gives caller cancellation precedence even when the deadline fires first", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const { client } = setup(() => new Promise(() => {}));
      const pending = client["auth.config"]({}, { signal: caller.signal });
      const cancelled = pending.catch((error: unknown) => error);
      // Both happen before the rejected fetch is observed by the request path.
      vi.advanceTimersByTime(45_000);
      caller.abort(new DOMException("Left the page", "AbortError"));
      await expect(pending).rejects.toBe(caller.signal.reason);
      expect(await cancelled).toBe(caller.signal.reason);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("asks for sign-in as soon as a refusal's headers arrive, even if its body stalls", async () => {
  vi.useFakeTimers();
  try {
    const onAuthenticationRequired = vi.fn();
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://host.example"),
      onAuthenticationRequired,
      fetch: async () => new Response(new ReadableStream({ start() {} }), { status: 401 }),
    });
    const pending = client["auth.config"]({});
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuthenticationRequired).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: "unauthorized", reason: "sign-in-required", retryable: false },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("bounds an unavailable JS body stream with a size-scaled fallback", async () => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | null | undefined;
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://host.example"),
      onAuthenticationRequired: vi.fn(),
      fetch: async (_url, init) => {
        signal = init?.signal;
        return {
          body: null,
          headers: new Headers(),
          arrayBuffer: () => new Promise(() => {}),
        } as Response;
      },
    });
    const pending = client["auth.config"]({});
    await vi.advanceTimersByTimeAsync(bufferedHostResponseTimeoutMs(16 * 1_024 * 1_024) - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { reason: "transport-timed-out", retryable: true },
    });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("cancels a pending body read immediately with the caller's reason", async () => {
  vi.useFakeTimers();
  try {
    const caller = new AbortController();
    const cancel = vi.fn();
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://host.example"),
      onAuthenticationRequired: vi.fn(),
      fetch: async () => new Response(new ReadableStream({ cancel })),
    });
    const pending = client["auth.config"]({}, { signal: caller.signal });
    const outcome = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    caller.abort(new DOMException("Left the page", "AbortError"));
    expect(await outcome).toBe(caller.signal.reason);
    expect(cancel).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("bounds browser-open RPC headers independently of the generic response allowance", async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | null | undefined;
  const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
    signal = init?.signal;
    return new Promise(() => {});
  });
  const client = createHttpHostApiClient({
    baseUrl: new URL("https://host.test"),
    fetch,
    onAuthenticationRequired: vi.fn(),
  });
  try {
    const result = client["commands.dispatch"]({
      type: "tab.open",
      target: { kind: "page", url: "about:blank", guest: true },
      idempotencyKey: "buffered-open",
    });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: { reason: "transport-timed-out", retryable: true },
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("reports authentication refusal when the 401 body is plain text", async () => {
  const onAuthenticationRequired = vi.fn();
  const client = createHttpHostApiClient({
    baseUrl: new URL("https://host.example"),
    onAuthenticationRequired,
    fetch: async () => new Response("Unauthorized", { status: 401 }),
  });
  await expect(client["auth.config"]({})).resolves.toMatchObject({
    ok: false,
    error: { code: "unauthorized", reason: "sign-in-required", retryable: false },
  });
  expect(onAuthenticationRequired).toHaveBeenCalledTimes(1);
});

it("gates optional RPCs on the current verified descriptor without blocking the session", async () => {
  const fetch = vi.fn(async () =>
    Response.json(
      {
        ok: false,
        error: {
          code: "not_found",
          reason: "unknown-method",
          message: "missing",
          retryable: false,
        },
      },
      { status: 404 },
    ),
  );
  const onVersionMismatch = vi.fn();
  let enabled = false;
  const client = createHttpHostApiClient({
    baseUrl: new URL("https://opensteer.example"),
    fetch,
    onAuthenticationRequired: vi.fn(),
    onVersionMismatch,
    supports: (capability) => enabled && capability === "mcp-servers-v1",
  });
  const unsupported = { ok: false, error: { reason: "unsupported", retryable: false } };
  const servers = {
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
  };
  await expect(client["harness.mcpServers.list"](servers)).resolves.toMatchObject(unsupported);
  await expect(
    client["commands.dispatch"]({
      ...servers,
      type: "harness.mcpServer.signIn",
      mcpServer: "docs",
      idempotencyKey: "newer-app",
    }),
  ).resolves.toMatchObject(unsupported);
  expect(fetch).not.toHaveBeenCalled();
  enabled = true;
  await expect(client["harness.mcpServers.list"](servers)).resolves.toMatchObject(unsupported);
  expect(fetch).toHaveBeenCalledOnce();
  // What every Home has is never asked for, whatever this one is thought to lack.
  await client["automaticModels.get"]({});
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(onVersionMismatch).not.toHaveBeenCalled();
});

it.each([undefined, () => null])(
  "lets the Home answer an optional RPC while its capabilities are unknown",
  async (supports) => {
    const fetch = vi.fn(async () => Response.json({ ok: true, data: { type: "unread" } }));
    const client = createHttpHostApiClient({
      baseUrl: new URL("https://opensteer.example"),
      fetch,
      onAuthenticationRequired: vi.fn(),
      ...(supports ? { supports } : {}),
    });
    await client["automaticModels.get"]({});
    await client["commands.dispatch"]({ type: "tab.reopen", idempotencyKey: "unknown" });
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

it.each([
  ["x-opensteer-file-size", "6"],
  ["x-opensteer-file-truncated", "true"],
])("refuses an incomplete binary reply indicated by %s", async (header, value) => {
  const client = createHttpHostApiClient({
    baseUrl: new URL("https://opensteer.example"),
    fetch: async () => new Response("abc", { headers: { [header]: value } }),
    onAuthenticationRequired: vi.fn(),
  });
  const result = await client["file.content"]({
    threadId: null,
    resource: { kind: "home", key: "report", revision: "1" },
  });
  expect(result.ok).toBe(false);
});
