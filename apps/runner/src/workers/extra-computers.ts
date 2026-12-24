import { existsSync } from "node:fs";
// oxlint-disable-next-line opensteer/no-raw-host-network -- PCC is a local Unix socket. HostTransport would send this to the Home.
import { request } from "node:http";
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
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      request(
        {
          socketPath: this.#socketPath,
          path: "/v1/status",
          method: "POST",
          agent: false,
          signal: AbortSignal.timeout(3000),
          headers: { "content-type": "application/json", "content-length": 2 },
        },
        resolve,
      )
        .on("error", reject)
        .end("{}");
    });
    let json = "";
    response.setEncoding("utf8");
    for await (const chunk of response) {
      json += chunk;
      if (json.length > 64 * 1024) throw new Error("Oversized reply");
    }
    if (response.statusCode !== 200) throw new Error("No allowance");
    return allowance.parse(JSON.parse(json));
  }
}
