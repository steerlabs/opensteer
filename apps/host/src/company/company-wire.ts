import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { CompanyBundleSchema, CompanySecretsSchema } from "@opensteer/core";
import { readBoundedText } from "@opensteer/shared/boundedJson";
import { z } from "zod";

/**
 * What this Home says to its company's server and hears from it: the "Contract" of the company
 * design, and all of it. An answer counts only when it is one of the contract's, whole. Everything
 * else (a hotel's sign-in page, a redirect, a broken proxy) is no answer, and changes nothing.
 */

/** A key this Home makes for itself. The server only ever gets its hash. */
export const makeCompanyKey = () => `ose_${randomBytes(32).toString("base64url")}`;
export const companyKeyHash = (key: string) => createHash("sha256").update(key).digest("hex");

const mostSent = 1024 * 1024;
const mostReceived = 32 * 1024 * 1024;
/** Without a byte for this long, or without an end for `longestMs`, it is no answer. */
const silentMs = 30_000;
const longestMs = 5 * 60_000;

const PersonSchema = z.object({
  id: z.string().min(1).max(500),
  name: z.string().max(500),
  email: z.string().max(500),
});
const JoinedSchema = z.object({
  person: PersonSchema,
  company: z.object({
    name: z.string().trim().min(1).max(200),
    supportUrl: z
      .url({ protocol: /^https$/u })
      .optional()
      .catch(undefined),
  }),
});
export type CompanyJoined = z.infer<typeof JoinedSchema>;
const NewsSchema = z.object({
  /** Whom the key belongs to, as the company knows them now. An answer without is somebody else's. */
  person: PersonSchema,
  rules: CompanyBundleSchema.optional(),
  secrets: z
    .object({
      version: z.string().min(1).max(128),
      values: CompanySecretsSchema,
    })
    .optional(),
});
export type CompanyNews = z.infer<typeof NewsSchema>;

export interface CompanyCheckIn {
  readonly instance: string;
  readonly newKey?: string;
  readonly rules: string | null;
  readonly refused?: string;
  readonly secrets: string | null;
  readonly computer: {
    readonly name: string;
    readonly platform: CompanyPlatform;
    readonly version: string;
  };
  readonly problems: readonly {
    readonly code: string;
    readonly about?: string;
    readonly detail?: string;
  }[];
}
type CompanyPlatform = "macos" | "windows" | "linux";
export const companyPlatform: CompanyPlatform =
  process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

type CompanyExchange =
  | { readonly kind: "joined"; readonly joined: CompanyJoined }
  /** The server says no: this code earns nothing (any more), or the person has too many computers. */
  | { readonly kind: "refused"; readonly code: "invalid" | "expired" | "too-many-computers" }
  | { readonly kind: "none" };
type CompanyWord =
  | { readonly kind: "news"; readonly news: CompanyNews }
  | { readonly kind: "ended" | "unknown" | "no-rules" }
  | { readonly kind: "none" };

const none = { kind: "none" } as const;
const pack = promisify(gzip);

export class CompanyWire {
  readonly #fetch: typeof fetch;
  readonly #closed = new AbortController();

  /** The Host's own `fetch` trusts what this computer trusts, a company's own authority included. */
  constructor(options: { readonly fetch?: typeof fetch | undefined } = {}) {
    this.#fetch = options.fetch ?? fetch;
  }

  close(): void {
    this.#closed.abort(new Error("Opensteer is stopping"));
  }

  /**
   * Whether a company's server answers there: one that is asked without a key says that it does not
   * know it. `none`: nobody answered, or only something in front of it.
   */
  async greets(server: string): Promise<"yes" | "no" | "none"> {
    const answer = await this.#send(server, "/check-in", { withinMs: 10_000 });
    if (!answer || answer.status >= 500) return "none";
    return answer.status === 401 && codeOf(answer.body) === "unknown" ? "yes" : "no";
  }

  /** Trades a code for being known by a key. The same three again get the same answer. */
  async exchange(
    server: string,
    input: { readonly code: string; readonly verifier: string; readonly key: string },
  ): Promise<CompanyExchange> {
    const { code, verifier, key } = input;
    const answer = await this.#send(server, "/join/token", {
      body: { code, verifier, key: companyKeyHash(key) },
    });
    if (answer?.status === 200) {
      const joined = JoinedSchema.safeParse(answer.body);
      return joined.success ? { kind: "joined", joined: joined.data } : none;
    }
    const said = codeOf(answer?.body);
    if (answer?.status === 400 && (said === "invalid" || said === "expired"))
      return { kind: "refused", code: said };
    if (answer?.status === 409 && said === "too-many-computers")
      return { kind: "refused", code: said };
    return none;
  }

  async checkIn(server: string, key: string, said: CompanyCheckIn): Promise<CompanyWord> {
    const answer = await this.#send(server, "/check-in", { key, body: said, packed: true });
    if (answer?.status === 200) {
      const news = NewsSchema.safeParse(answer.body);
      return news.success ? { kind: "news", news: news.data } : none;
    }
    const code = codeOf(answer?.body);
    if (answer?.status === 401 && (code === "ended" || code === "unknown")) return { kind: code };
    if (answer?.status === 503 && code === "no-rules") return { kind: code };
    return none;
  }

  /** Gives a key back. True once the server knows it, or never did. */
  async giveBack(server: string, key: string): Promise<boolean> {
    const answer = await this.#send(server, "/check-in", { key, method: "DELETE" });
    return (
      answer?.status === 200 ||
      (answer?.status === 401 && ["ended", "unknown"].includes(codeOf(answer.body) ?? ""))
    );
  }

  /** Undefined for no answer at all. A body that is not JSON answers with none. */
  async #send(
    server: string,
    path: string,
    request: {
      readonly key?: string;
      readonly method?: "DELETE";
      readonly body?: unknown;
      /** Only a check-in is packed on its way there. */
      readonly packed?: true;
      /** While a person waits for the answer. */
      readonly withinMs?: number;
    },
  ): Promise<{ readonly status: number; readonly body: unknown } | undefined> {
    const silent = new AbortController();
    const listen = () =>
      setTimeout(() => silent.abort(new Error("The company's server went silent")), silentMs);
    let timer = listen();
    const signal = AbortSignal.any([
      this.#closed.signal,
      silent.signal,
      AbortSignal.timeout(request.withinMs ?? longestMs),
    ]);
    try {
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (request.body !== undefined) {
        const text = JSON.stringify(request.body);
        if (Buffer.byteLength(text) > mostSent) return undefined;
        body = new Uint8Array(request.packed ? await pack(text) : Buffer.from(text));
      }
      const response = await this.#fetch(new URL(path, server), {
        method: request.method ?? "POST",
        // A redirect is another server's word, and would be told the key.
        redirect: "manual",
        credentials: "omit",
        headers: {
          accept: "application/json",
          ...(request.key ? { authorization: `Bearer ${request.key}` } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
          ...(request.packed ? { "content-encoding": "gzip" } : {}),
        },
        ...(body ? { body } : {}),
        signal,
      });
      // Counted as it is unpacked: little on the way can be very much here.
      const text = await readBoundedText(response, {
        maximumBytes: mostReceived,
        signal,
        fatalUtf8: true,
        onProgress: () => {
          clearTimeout(timer);
          timer = listen();
        },
      });
      return { status: response.status, body: parsed(text) };
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const CodeSchema = z.object({ code: z.string() });
const codeOf = (body: unknown) => CodeSchema.safeParse(body).data?.code;
