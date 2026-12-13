/** JSON between the Home and its private worker. A build is the digest of immutable
 * bytes. Only the loader needs to know what kind of entrypoint those bytes contain. */
import { z } from "zod";
import { CONTRACT_VERSION, EVENTS_PER_ANSWER } from "@opensteer/plugin-framework/contract";
import type { CredentialGrant } from "@opensteer/plugin-credentials";

/** The worker's own date, which each plugin it loads runs at too. */
export const compatibilityDate = "2026-07-30";

/** Every header in this namespace is the host's word: the worker removes any that plugin code
 * set on its answer, and the Home removes any a caller set on a request. */
export function hostHeader(name: string) {
  return name.toLowerCase().startsWith("x-opensteer-plugin");
}
export const headers = {
  refused: "x-opensteer-plugin-refused",
  plugin: "x-opensteer-plugin",
  build: "x-opensteer-plugin-build",
  caller: "x-opensteer-plugin-caller",
  context: "x-opensteer-plugin-context",
  framed: "x-opensteer-plugin-framed",
  /** On the worker's 410: the host ended the invocation (`invocationEnded`). */
  ended: "x-opensteer-plugin-ended",
  /** On every answer once plugin code may run on in the worker's process outside any invocation:
   * only the process exiting ends that code, so the Home stops it when nothing is in flight. */
  lingering: "x-opensteer-plugin-lingering",
} as const;

/**
 * A body of unknown length crosses from the worker to the Home in frames: a 4-byte big-endian
 * length, then that many bytes, and a zero length to end it. workerd ends a chunked response
 * cleanly even when its body stream fails, so only the end frame tells the Home the body is whole.
 * A frame holds at most `frameBytes`: the worker splits a longer chunk.
 */
export const frameBytes = 64 * 1024;
export function frame(bytes: Uint8Array) {
  const framed = new Uint8Array(4 + bytes.byteLength);
  new DataView(framed.buffer).setUint32(0, bytes.byteLength);
  framed.set(bytes, 4);
  return framed;
}
export const lastFrame = new Uint8Array(4);

/** Frames the bytes written to it, splitting a chunk longer than `frameBytes`, and ends them with
 * `lastFrame`. `cut` fails the framed side at once, so it never ends with the end frame. */
export function framing() {
  let body!: TransformStreamDefaultController<Uint8Array>;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start: (controller) => void (body = controller),
    transform: (chunk, controller) => {
      for (let at = 0; at < chunk.byteLength; at += frameBytes)
        controller.enqueue(frame(chunk.subarray(at, at + frameBytes)));
    },
    flush: (controller) => controller.enqueue(lastFrame),
  });
  return { readable, writable, cut: (reason: unknown) => body.error(reason) };
}

/** The body inside `frame`d bytes. It fails with `cut()` when the frames end before the end frame,
 * or at a frame longer than `frameBytes`, so it never holds more than one frame. */
export function unframe(framed: ReadableStream<Uint8Array>, cut: () => Error) {
  const reader = framed.getReader();
  // The bytes received and not yet passed on, kept as they arrived.
  const chunks: Uint8Array[] = [];
  let held = 0;
  let ended = false;
  const take = (size: number) => {
    const bytes = new Uint8Array(size);
    for (let at = 0; at < size;) {
      const chunk = chunks[0]!;
      const part = chunk.subarray(0, size - at);
      bytes.set(part, at);
      at += part.byteLength;
      if (part.byteLength === chunk.byteLength) chunks.shift();
      else chunks[0] = chunk.subarray(part.byteLength);
    }
    held -= size;
    return bytes;
  };
  const fail = () => {
    void reader.cancel().catch(() => {});
    return cut();
  };
  // The length of the frame being received, once its 4 bytes are here.
  let size: number | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (ended && held) throw fail();
        if (size === undefined && held >= 4) {
          size = new DataView(take(4).buffer).getUint32(0);
          if (size > frameBytes) throw fail();
          if (size === 0) ended = true;
        }
        if (size && held >= size) {
          controller.enqueue(take(size));
          size = undefined;
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          if (!ended || held) throw cut();
          controller.close();
          return;
        }
        if (value.byteLength) {
          chunks.push(value);
          held += value.byteLength;
        }
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

const name = z.string().min(1).max(1024);
const count = z.int().nonnegative();
const time = z.number().min(0).max(8.64e15);
const stringMap = z.record(z.string(), z.string());
const jsonObject = z.record(z.string(), z.json());
export const build = z.string().regex(/^[a-f0-9]{64}$/u);
/** The worker refuses past these, and the Home bounds what it reads and waits for by them. */
export const limits = {
  sourceBytes: 20 * 1024 * 1024,
  bundleBytes: 64 * 1024 * 1024,
  compileMs: 180_000,
  /** How long one invocation of plugin code may run, by what started it. Past it the invocation
   * ends interrupted, whether or not the plugin code honoured a stop: from then on its database,
   * capabilities, credentials and the Home refuse it. workerd cannot stop the code itself, which
   * runs on without them until the host process exits. The Home waits a little longer for that
   * answer. */
  invocationMs: {
    call: 5 * 60_000,
    migrate: 5 * 60_000,
    wake: 2 * 60_000,
    hook: 2 * 60_000,
    check: 2 * 60_000,
    run: 2 * 60_000,
  },
  /** A stopped invocation (removal, a new build, its caller gone) gets this long to end. */
  stopGraceMs: 30_000,
} as const;
export type Build = z.infer<typeof build>;
export const context = z.object({
  invocation: name,
  via: name,
  reference: name.nullable(),
  kind: z.enum(["tool", "mcp", "request", "internal"]),
  name,
  approval: name.nullish(),
  build: build.optional(),
  firstResponseBy: time.optional(),
  /** When the invocation ends (epoch ms), whatever its plugin code is still doing. */
  endsBy: time.optional(),
  readsUnavailableParts: z.boolean().optional(),
  revision: z.string().optional(),
});
export type CallContext = z.infer<typeof context>;

const error = z.object({
  reason: name,
  message: z.string(),
  url: z.string().optional(),
  retryAfterMs: count.optional(),
});
const result = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value }),
    z.object({ ok: z.literal(false), error }),
  ]);
/** HTTP 410 before response headers. An already-started stream is aborted
 * because HTTP cannot replace its status or send a second response. */
export const invocationEnded = z.object({
  ok: z.literal(false),
  error: z.object({
    reason: z.enum(["PluginRemoved", "BuildReplaced", "TimedOut"]),
    message: z.string(),
  }),
});
export type InvocationEnded = z.infer<typeof invocationEnded>;

const ok = z.object({ ok: z.literal(true) });
const owner = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("app") }),
  z.object({ kind: z.literal("user"), userId: name }),
]);
export const account = z.object({ name, owner, accountId: name.optional() });
const event = z.object({
  id: name,
  kind: z.enum(["linked", "unlinking"]),
  cause: z.enum(["link", "deploy", "unlink", "removed"]),
  account: account.extend({ label: z.string(), externalId: z.string().nullable() }),
  invocation: name.optional(),
  trace: z.object({ traceId: name, spanId: name }).optional(),
});
const profile = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), info: stringMap }),
  z.object({ status: z.literal("unchecked") }),
  z.object({
    status: z.literal("failed"),
    kind: z.enum([
      "unauthorized",
      "forbidden",
      "rate_limited",
      "unavailable",
      "rejected",
      "unverified",
    ]),
    message: z.string(),
  }),
]);
const workflow = z.object({ workflow: name, executionId: name });
const run = z.discriminatedUnion("kind", [
  workflow.extend({ kind: z.literal("workflow") }),
  z.object({ kind: z.literal("scheduled"), job: name, slot: name }),
]);

const failure = z.object({
  reason: z.enum(["missing-setting", "invalid-setting", "start-failed"]),
  message: z.string(),
  settings: z.array(z.string()).max(1000),
  at: time,
});
const auth = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("secrets"),
      label: z.string(),
      fields: jsonObject,
      guide: z.string().optional(),
      plain: z.array(name).optional(),
    })
    .catchall(z.json()),
  z
    .object({
      type: z.literal("oauth2"),
      response: jsonObject,
      discover: z.string().optional(),
      authorizationUrl: z.string().optional(),
      tokenUrl: z.string().optional(),
      revocationUrl: z.string().optional(),
      scopes: z.array(z.string()).optional(),
      authorizationParams: stringMap.optional(),
      pkce: z.literal(false).optional(),
    })
    .catchall(z.json()),
]);
const hosts = z.array(z.string().regex(/^(?:\*\.)?[a-z0-9_][a-z0-9_.-]*(?::\d{1,5})?$/u)).min(1);
export const description = z.object({
  contractVersion: z.literal(CONTRACT_VERSION),
  appsVersion: name,
  effectVersion: name,
  mcp: z
    .union([
      z.literal("unknown"),
      z.object({
        path: z.literal("/mcp"),
        name,
        version: name,
        instructions: z.string().nullable(),
        ownTools: z.array(name).optional(),
      }),
    ])
    .nullable(),
  accounts: z.array(
    z.object({
      name,
      owner: z.enum(["user", "app"]),
      many: z.literal(true).optional(),
      provider: z.object({
        name,
        auth: z.record(name, auth),
        hosts,
        checked: z.literal(true).optional(),
      }),
    }),
  ),
  settings: z.array(
    z.object({
      name,
      kind: z.enum(["text", "secret", "generated"]),
      label: z.string().nullable(),
      description: z.string().nullable(),
      default: z.string().nullable(),
      checked: z.boolean(),
    }),
  ),
  scheduledJobs: z.union([
    z.literal("unknown"),
    z.array(
      z.object({
        name,
        cron: name,
        timeZone: z.string().nullable(),
        next: time.nullable(),
        calculateNextRunFromPrevious: z.boolean(),
        skipIfOlderThanMs: count,
      }),
    ),
  ]),
  unknownReason: z.string().nullable(),
  startFailure: failure.nullable(),
  publicPaths: z.array(z.string()),
  hooks: z.object({ onLink: count, onUnlink: count }).optional(),
  http: z.object({ firstResponseMs: count.nullable() }),
  workflows: z.union([z.literal("unknown"), z.array(name)]).optional(),
  events: z
    .array(z.object({ name, description: z.string(), payload: jsonObject, filters: jsonObject }))
    .optional(),
});
export type Description = z.infer<typeof description>;
const migrations = z.array(z.tuple([count, name]));
export const compile = z.object({
  files: z.record(
    z.string(),
    z.union([z.string(), z.object({ encoding: z.literal("base64"), content: z.string() })]),
  ),
  packageJson: z
    .object({
      dependencies: stringMap.optional(),
      devDependencies: stringMap.optional(),
      peerDependencies: stringMap.optional(),
      optionalDependencies: stringMap.optional(),
    })
    .catchall(z.json()),
});
export type Compile = z.infer<typeof compile>;
const compiled = z.discriminatedUnion("ok", [
  ok.extend({
    bundle: z.string(),
    digest: build,
    bytes: count,
    warnings: z.array(z.string()),
    /** What the build declares, read with no accounts, database or network. */
    description,
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type Compiled = z.infer<typeof compiled>;
const query = z.object({
  sql: z.string(),
  params: z.array(z.union([z.string(), z.number(), z.null()])).optional(),
  maxRows: count,
  maxBytes: count,
  maxCellChars: count,
});
const queryResult = result(
  z.object({
    columns: z.array(z.string()),
    rows: z.array(z.array(z.json())),
    truncated: z.boolean(),
    rowsRead: count,
  }),
);
const route = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O) => ({
  input,
  output,
});
const named = z.object({ build });
/** Health is GET. The other control routes are POST. All non-control paths including
 * /mcp carry an unmodified HTTP body and the four routing headers above. The Home is the
 * only clock: it wakes a plugin under a grant it issued, as it makes any other call. */
export const routes = {
  "/__host/health": route(z.undefined(), ok.extend({ workerdVersion: z.string() })),
  "/__host/compile": route(compile, compiled),
  "/__host/prepare": route(
    named,
    z.object({ description, migrated: z.object({ applied: migrations, unknown: migrations }) }),
  ),
  "/__host/activate": route(named, ok),
  "/__host/wake": route(named, ok),
  "/__host/stop-wake": route(z.undefined(), ok),
  /** The Home no longer wants the answer to `invocation` (its caller left or stopped reading):
   * the worker ends it now. workerd does not tell the worker when the Home drops a response. */
  "/__host/stop-call": route(z.object({ invocation: name }), ok),
  "/__host/account-event": route(
    named.extend({ event }),
    z.discriminatedUnion("ok", [
      ok.extend({ profile: profile.optional() }),
      z.object({ ok: z.literal(false), error, profile: profile.optional() }),
    ]),
  ),
  "/__host/check-account": route(named.extend({ account, invocation: name }), result(profile)),
  "/__host/run": route(
    z.discriminatedUnion("action", [
      named.extend({ action: z.enum(["cancel", "rerun"]), run }),
      named.extend({
        action: z.literal("runJob"),
        run: z.object({ name }),
        once: z.literal(true).optional(),
      }),
    ]),
    result(z.object({ run, action: z.enum(["cancelled", "cancelling", "restarted", "started"]) })),
  ),
  "/__host/query": route(query, queryResult),
  "/__host/remove": route(z.undefined(), ok),
} as const;

const recordedError = z.object({
  tag: z.string().nullable(),
  message: z.string(),
  detail: z.json(),
});
const span = z.object({
  traceId: name,
  spanId: name,
  parentSpanId: name.nullable(),
  name: z.string(),
  kind: z.enum(["internal", "server", "client", "producer", "consumer"]),
  startTime: z.string(),
  endTime: z.string(),
  status: z.enum(["ok", "error", "interrupted"]),
  attributes: jsonObject,
  events: z.array(z.object({ name: z.string(), time: z.string(), attributes: jsonObject })),
});
const log = z.object({
  time,
  level: z.enum(["Trace", "Debug", "Info", "Warn", "Error", "Fatal"]),
  message: z.array(z.json()),
  annotations: jsonObject,
  traceId: z.string().nullable(),
  spanId: z.string().nullable(),
});
const update = z.object({
  run,
  status: z.enum([
    "running",
    "sleeping",
    "waiting",
    "suspended",
    "cancelling",
    "parked",
    "retrying",
    "skipped",
    "failed",
    "completed",
    "cancelled",
  ]),
  time,
  payload: z.json().optional(),
  error: recordedError.nullish(),
  wakeAt: time.nullish(),
  traceId: z.string().nullish(),
  forUser: z.string().nullish(),
  stateCleared: z.literal(true).optional(),
});
const attempt = z.object({
  run: workflow,
  step: z.string(),
  attempt: count,
  status: z.enum(["ok", "error", "suspended"]),
  replayed: z.boolean(),
  error: recordedError.nullable(),
  startTime: time,
  durationMs: z.number(),
  traceId: z.string().nullable(),
});
export const telemetry = z
  .object({
    spans: z.array(span),
    logs: z.array(log),
    runs: z.array(update).optional(),
    steps: z.array(attempt).optional(),
    dropped: count.optional(),
  })
  .refine(
    (b) => b.spans.length + b.logs.length + (b.runs?.length ?? 0) + (b.steps?.length ?? 0) <= 20000,
  );
export const report = z.object({
  nextWakeAt: time.nullable(),
  pagesChanged: z.boolean(),
  status: z.object({
    failure: failure.nullable(),
    build: build.nullable(),
    parked: z
      .array(
        z.object({
          kind: z.enum(["workflow", "scheduled-job", "entity"]),
          name: z.string(),
          runs: count,
        }),
      )
      .max(1000),
  }),
  batch: telemetry.nullable(),
  events: z
    .array(
      z.object({
        seq: count,
        id: name,
        build: z.string().nullish(),
        name,
        occurredAt: time,
        data: z.json(),
        member: z.string().nullable(),
      }),
    )
    .max(EVENTS_PER_ANSWER)
    .optional(),
  eventsDropped: z.object({ count, oldestAt: time }).optional(),
});
export type Report = z.infer<typeof report>;

const part = z.union([z.string(), z.object({ field: name })]);
const placement = z.object({
  in: z.enum(["header", "query"]),
  name,
  value: z.array(z.union([part, z.object({ base64: z.array(part) })])),
});
export const credentialGrant = z.object({
  accountId: name,
  generation: count,
  label: z.string(),
  method: name,
  provider: name,
  fields: stringMap,
  primary: name,
  hosts,
  plain: z.array(name).optional(),
  request: z.array(placement).optional(),
  managed: z.boolean().optional(),
  expiresAt: time.nullish(),
  scopes: z.array(z.string()).optional(),
}) satisfies z.ZodType<CredentialGrant>;
export type { CredentialGrant };

/** The Home looks up its issued invocation and checks plugin, build and allowed
 * links on every callback. Account selectors in the payload grant no authority. */
export const stamp = z.object({ plugin: name, build, invocation: name });
export type Stamp = z.infer<typeof stamp>;
/** What started an invocation of plugin code. */
export type InvocationSource = keyof typeof limits.invocationMs;

export const callbacks = {
  "/capabilities/accounts/token": route(
    stamp.extend({ account, use: z.object({ caller: name.nullable(), invocation: name }) }),
    result(credentialGrant),
  ),
  "/capabilities/accounts/list": route(
    stamp.extend({ name, owner }),
    result(
      z.object({
        accounts: z.array(z.object({ accountId: name, label: z.string() })),
        url: z.string().nullable(),
      }),
    ),
  ),
  "/capabilities/accounts/owners": route(
    stamp.extend({ name }),
    result(z.array(z.object({ owner, label: z.string(), accountId: name.optional() }))),
  ),
  "/capabilities/accounts/rejected": route(
    stamp.extend({ account, accountId: name, generation: count }),
    result(z.object({ renewed: z.boolean() })),
  ),
  "/capabilities/settings/read": route(
    stamp,
    result(z.object({ values: stringMap, version: z.string(), url: z.string().nullable() })),
  ),
  "/capabilities/pages/changed": route(stamp, ok),
  "/capabilities/telemetry/export": route(stamp.extend({ batch: telemetry }), ok),
  /** The invocation stored work that is due now and must not wait for its report: the Home
   * wakes the plugin soon. A hint only; the report says the same. */
  "/work-queued": route(stamp, ok),
  "/report": route(
    stamp.extend({
      report,
      source: z.enum(["call", "wake", "migrate", "hook", "check", "run"]),
    }),
    ok,
  ),
} as const;
export type Route = keyof typeof routes;
export type Input<R extends Route> = z.input<(typeof routes)[R]["input"]>;
export type Output<R extends Route> = z.output<(typeof routes)[R]["output"]>;
export type Callback = keyof typeof callbacks;
export type CallbackInput<R extends Callback> = z.infer<(typeof callbacks)[R]["input"]>;
export type CallbackOutput<R extends Callback> = z.infer<(typeof callbacks)[R]["output"]>;
