// oxlint-disable-next-line opensteer/no-raw-host-network -- PCC is a local Unix socket. HostTransport would send this to the Home.
import { request } from "node:http";
import { z } from "zod";

export const pccSocket = "/run/opensteer-pcc/api.sock";

// PCC allows 2s for local closure and 1s for Account forwarding. Leave 1.5s for scheduling.
export const releaseTimeoutMs = 4500;

const positive = z.int().positive();
const roots = z.array(z.string().startsWith("/"));
const layout = z.object({ readWrite: roots, readOnly: roots, private: roots });
export type WorkerLayout = z.infer<typeof layout>;
const status = z.object({
  layout,
  now: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
  available: z.boolean(),
  reason: z.literal("incompatible").optional(),
  active: z.int().nonnegative(),
  limit: z.int().nonnegative(),
  ready: z.int().nonnegative(),
  poolStarting: z.int().nonnegative().optional(),
  worker: z.object({ memoryMiB: positive, vcpus: positive.optional() }),
  limits: z.object({
    defaultLeaseSeconds: positive,
    maxWaitSeconds: positive,
    maxAgeSeconds: positive,
  }),
});
const connection = z.object({
  address: z.ipv4(),
  user: z.string().regex(/^[a-z_][a-z0-9_-]*$/u),
  port: positive.max(65535),
  identityFile: z.string().startsWith("/"),
  hostKey: z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/]+=*(?: [^\r\n]*)?$/u),
});
const worker = z.object({
  id: z.uuid(),
  state: z.enum(["starting", "running", "unavailable", "ended", "erased"]),
  version: z.string(),
  leaseUntil: z.iso.datetime().nullable(),
  maxUntil: z.iso.datetime().nullish(),
  endReason: z
    .string()
    .regex(/^[a-z-]+$/u)
    .optional(),
  ssh: connection.optional(),
});
export type WorkerConnection = z.infer<typeof connection>;
export type Worker = z.infer<typeof worker>;

const refusal = z.object({
  error: z.object({
    reason: z.string().regex(/^[a-z-]{1,64}$/u),
    accessClosed: z.boolean().optional(),
  }),
});

export class PccRefusal extends Error {
  readonly reason: string;
  readonly accessClosed: boolean;

  constructor(reason: string, accessClosed: boolean) {
    super("PCC request refused (" + reason + ")");
    this.reason = reason;
    this.accessClosed = accessClosed;
  }
}

export class PccClient {
  readonly socketPath: string;
  readonly #labels;
  constructor(runnerId: string, socketPath = pccSocket) {
    this.#labels = { app: "opensteer-runner", runner: runnerId };
    this.socketPath = socketPath;
  }

  status(signal: AbortSignal) {
    return this.#post("status", {}, status, signal);
  }
  async list(signal?: AbortSignal) {
    return (
      await this.#post(
        "list",
        { labels: this.#labels },
        z.object({ workers: z.array(z.object({ id: z.uuid() })) }),
        signal,
      )
    ).workers;
  }
  create(id: string, leaseSeconds: number, signal: AbortSignal) {
    return this.#post("create", { id, leaseSeconds, labels: this.#labels }, worker, signal);
  }
  wait(id: string, version: string, timeoutSeconds: number, signal: AbortSignal) {
    return this.#post("wait", { id, version, timeoutSeconds }, worker, signal);
  }
  get(id: string, signal?: AbortSignal) {
    return this.#post("get", { id }, worker, signal);
  }
  extend(id: string, leaseSeconds: number) {
    return this.#post("extend", { id, leaseSeconds }, worker);
  }
  release(id: string, signal = AbortSignal.timeout(releaseTimeoutMs)) {
    return this.#post(
      "release",
      { id },
      z.object({ state: z.literal("released"), accessClosed: z.boolean().optional() }),
      signal,
    );
  }

  async #post<T>(
    method: string,
    fields: object,
    schema: z.ZodType<T>,
    signal = AbortSignal.timeout(3000),
  ): Promise<T> {
    const body = JSON.stringify(fields);
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socketPath,
          path: "/v1/" + method,
          method: "POST",
          agent: false,
          signal,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        resolve,
      );
      req.on("error", reject);
      req.end(body);
    });
    let json = "";
    response.setEncoding("utf8");
    for await (const chunk of response) {
      json += chunk;
      if (json.length > 1024 * 1024) throw new Error("Oversized worker reply");
    }
    const reply: unknown = JSON.parse(json);
    if (response.statusCode !== 200) {
      const { error } = refusal.parse(reply);
      throw new PccRefusal(error.reason, method === "release" && error.accessClosed === true);
    }
    return schema.parse(reply);
  }
}
