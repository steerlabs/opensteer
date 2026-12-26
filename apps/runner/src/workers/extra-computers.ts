import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
// oxlint-disable-next-line opensteer/no-raw-host-network -- PCC is a local Unix socket. HostTransport would send this to the Home.
import { request } from "node:http";
import { join } from "node:path";
import { delay } from "@opensteer/shared/delay";
import { z } from "zod";

const pccSocket = "/run/opensteer-pcc/api.sock";
// Nobody tells the computer when the person flips the switch.
const askAgainMs = 15_000;

const allowance = z.object({
  available: z.boolean(),
  limit: z.int().nonnegative(),
  now: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
});

/**
 * Whether a Cloud Computer may use others for heavy commands just now. `pcc run` asks for itself
 * each time; here it only decides how a Run is told of it, so an answer some seconds old will do.
 */
export class ExtraComputers {
  readonly #socketPath: string;
  #allowance: z.infer<typeof allowance> | undefined;
  #asking = false;
  #askedAt = -Infinity;

  constructor(socketPath = pccSocket) {
    this.#socketPath = socketPath;
  }

  /** By the last answer, and none counts as no. Asks for the next one meanwhile. */
  enabled(): boolean {
    void this.#ask();
    const last = this.#allowance;
    return (
      !!last?.available &&
      last.limit > 0 &&
      (!last.expiresAt || Date.parse(last.expiresAt) > Math.max(Date.now(), Date.parse(last.now)))
    );
  }

  async #ask(): Promise<void> {
    if (this.#asking || Date.now() - this.#askedAt < askAgainMs) return;
    this.#asking = true;
    this.#askedAt = Date.now();
    try {
      this.#allowance = existsSync(this.#socketPath) ? await this.#read() : undefined;
    } catch {
      // A moment without an answer changes nothing.
    } finally {
      this.#asking = false;
    }
  }

  async #read(): Promise<z.infer<typeof allowance>> {
    const { status, reply } = await askPcc(this.#socketPath, "status", {}, 3000);
    if (status !== 200) throw new Error("No allowance");
    return allowance.parse(reply);
  }
}

/** One question to the computer's own `pcc` service. */
async function askPcc(
  socketPath: string,
  method: string,
  fields: object,
  withinMs: number,
): Promise<{ status: number | undefined; reply: unknown }> {
  const body = JSON.stringify(fields);
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    request(
      {
        socketPath,
        path: `/v1/${method}`,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(withinMs),
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      resolve,
    )
      .on("error", reject)
      .end(body);
  });
  let json = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    json += chunk;
    if (json.length > 64 * 1024) throw new Error("Oversized reply");
  }
  return { status: response.statusCode, reply: JSON.parse(json) as unknown };
}

const shutOff = z.object({ accessClosed: z.literal(true) });
const shutOffAlready = z.object({ error: shutOff });

/**
 * Earlier Runners could start a whole agent on an extra computer, which then wrote to this one's
 * files. They kept a record from before that start until the computer was shut off, and only
 * without one did they say that nothing of an earlier start still runs. This Runner starts no agent
 * there, so it shuts off what one of them left, once, before it says the same. False if that could
 * not be proven in time: the records stay for the next start.
 */
export async function shutOffLeftExtraComputers(
  privateRoot: string,
  {
    socketPath = pccSocket,
    withinMs = 30_000,
    signal,
  }: { socketPath?: string; withinMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  const folder = join(privateRoot, "opensteer", "workers");
  const records = await readdir(folder, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  // <extra computer>.<Run>.<binding generation>.<task>
  const left = new Map<string, string[]>();
  for (const record of records) {
    const id = /^([0-9a-f-]{36})\.[^.]+\.\d+\.[^.]+$/u.exec(record.name)?.[1];
    if (record.isFile() && id)
      left.set(id, [...(left.get(id) ?? []), join(record.parentPath, record.name)]);
  }
  const until = Date.now() + withinMs;
  while (left.size > 0) {
    await Promise.all(
      [...left].map(async ([id, files]) => {
        const answer = await askPcc(socketPath, "release", { id }, 4500).catch(() => undefined);
        const off =
          answer?.status === 200
            ? shutOff.safeParse(answer.reply).success
            : shutOffAlready.safeParse(answer?.reply).success;
        if (!off) return;
        await Promise.all(files.map((file) => rm(file, { force: true })));
        left.delete(id);
      }),
    );
    if (left.size === 0) break;
    // The service can come up after the Runner.
    if (Date.now() + 2000 > until) return false;
    await delay(2000, signal);
  }
  return true;
}
