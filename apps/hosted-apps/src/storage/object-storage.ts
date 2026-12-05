import { createHash, createHmac } from "node:crypto";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";

export interface StoredObject {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly etag?: string;
}

/**
 * Minimal S3/R2-compatible object storage interface used for:
 * - Static app files (`static/<hostedAppId>/<sha256>/<path>`) — served directly by `edge` ($0 egress on R2)
 * - Server source archives (`archives/<hostedAppId>/<deployId>.tar.gz`) — pulled by `worker`
 */
export interface ObjectStorage {
  open(key: string, method: "GET" | "HEAD", signal?: AbortSignal): Promise<Response | null>;
  uploadUrl(key: string, sizeBytes: number, lifetimeSeconds: number): string;
  copy(source: string, destination: string, signal?: AbortSignal): Promise<void>;
  put(
    key: string,
    body: Uint8Array,
    options?: { readonly contentType?: string; readonly signal?: AbortSignal },
  ): Promise<void>;
  get(
    key: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<StoredObject | null>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  deletePrefix(prefix: string, signal?: AbortSignal): Promise<number>;
}

export interface S3ObjectStorageConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly archiveBucket?: string;
  readonly region?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly fetch?: typeof fetch;
}

const defaultMaxObjectBytes = 64 * 1_024 * 1_024;
const requestTimeoutMs = 60_000;

const encodePathSegment = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

function encodeKeyPath(bucket: string, key: string): string {
  const clean = key.replace(/^\/+/u, "");
  if (!clean) return `/${encodePathSegment(bucket)}`;
  return `/${encodePathSegment(bucket)}/${clean.split("/").map(encodePathSegment).join("/")}`;
}

const sha256Hex = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const hmacSha256 = (key: string | Buffer, value: string) =>
  createHmac("sha256", key).update(value).digest();
const emptySha256 = sha256Hex("");

/**
 * Zero-dependency S3 / Cloudflare R2 SigV4 client using native Node crypto + fetch.
 */
export class S3ObjectStorage implements ObjectStorage {
  readonly #endpoint: string;
  readonly #bucket: string;
  readonly #archiveBucket: string | undefined;
  readonly #region: string;
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  readonly #fetch: typeof fetch;

  constructor(config: S3ObjectStorageConfig) {
    this.#endpoint = config.endpoint.replace(/\/+$/u, "");
    this.#bucket = config.bucket;
    this.#archiveBucket = config.archiveBucket;
    this.#region = config.region ?? "auto";
    this.#accessKeyId = config.accessKeyId;
    this.#secretAccessKey = config.secretAccessKey;
    this.#fetch = config.fetch ?? fetch;
  }

  uploadUrl(key: string, sizeBytes: number, lifetimeSeconds: number): string {
    const path = encodeKeyPath(this.#bucketFor(key), key);
    const url = new URL(path, this.#endpoint);
    const time = signingTime(this.#region);
    const signedHeaders = "content-length;host;if-none-match";
    const query = canonicalQuery({
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.#accessKeyId}/${time.scope}`,
      "X-Amz-Date": time.dateTime,
      "X-Amz-Expires": String(lifetimeSeconds),
      "X-Amz-SignedHeaders": signedHeaders,
    });
    const headers = `content-length:${sizeBytes}\nhost:${url.host}\nif-none-match:*\n`;
    const request = ["PUT", path, query, headers, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
    const signature = this.#sign(request, time);
    return `${url.href}?${query}&X-Amz-Signature=${signature}`;
  }

  async copy(source: string, destination: string, signal?: AbortSignal): Promise<void> {
    const response = await this.#signedFetch({
      method: "PUT",
      key: destination,
      extraHeaders: { "x-amz-copy-source": encodeKeyPath(this.#bucketFor(source), source) },
      signal,
    });
    const body = new TextDecoder().decode(
      await readBoundedResponse(response, {
        maximumBytes: 16 * 1024,
        sizeError: () => new Error("Unexpected object storage copy response"),
      }),
    );
    if (!response.ok || !body.includes("<CopyObjectResult")) {
      throw new Error(`Object storage copy failed (HTTP ${response.status})`);
    }
  }

  async put(
    key: string,
    body: Uint8Array,
    options?: { readonly contentType?: string; readonly signal?: AbortSignal },
  ): Promise<void> {
    const contentType = options?.contentType ?? "application/octet-stream";
    const response = await this.#signedFetch({
      method: "PUT",
      key,
      body,
      extraHeaders: { "content-type": contentType },
      signal: options?.signal,
    });
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`Object storage PUT ${key} failed (HTTP ${response.status})`);
    }
  }

  async open(key: string, method: "GET" | "HEAD", signal?: AbortSignal): Promise<Response | null> {
    const response = await this.#signedFetch({ method, key, signal });
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new Error(`Object storage ${method} ${key} failed (HTTP ${response.status})`);
  }

  async get(
    key: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<StoredObject | null> {
    const response = await this.open(key, "GET", options?.signal);
    if (!response) return null;
    const body = await readBoundedResponse(response, {
      maximumBytes: options?.maxBytes ?? defaultMaxObjectBytes,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const etag = response.headers.get("etag") ?? undefined;
    return {
      body,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      ...(etag ? { etag } : {}),
    };
  }

  async delete(key: string, signal?: AbortSignal): Promise<void> {
    const response = await this.#signedFetch({
      method: "DELETE",
      key,
      signal,
    });
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) {
      throw new Error(`Object storage DELETE ${key} failed (HTTP ${response.status})`);
    }
  }

  async deletePrefix(prefix: string, signal?: AbortSignal): Promise<number> {
    const normalized = prefix.replace(/^\/+/u, "");
    let deleted = 0;
    let continuationToken: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const query: Record<string, string> = {
        "encoding-type": "url",
        "list-type": "2",
        "max-keys": "100",
        prefix: normalized,
        ...(continuationToken ? { "continuation-token": continuationToken } : {}),
      };
      const response = await this.#signedFetch({
        method: "GET",
        key: "",
        query,
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Object storage LIST ${normalized} failed (HTTP ${response.status})`);
      }
      const xmlBytes = await readBoundedResponse(response, {
        maximumBytes: 512 * 1_024,
        ...(signal ? { signal } : {}),
      });
      const xml = new TextDecoder("utf-8").decode(xmlBytes);
      const parsed = parseListV2Xml(xml, normalized);
      for (const key of parsed.keys) {
        await this.delete(key, signal);
        deleted += 1;
      }
      if (!parsed.isTruncated || !parsed.nextContinuationToken) {
        break;
      }
      continuationToken = parsed.nextContinuationToken;
    }
    return deleted;
  }

  async #signedFetch(input: {
    readonly method: "GET" | "HEAD" | "PUT" | "DELETE";
    readonly key: string;
    readonly query?: Readonly<Record<string, string>>;
    readonly body?: Uint8Array;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal | undefined;
  }): Promise<Response> {
    const path = encodeKeyPath(this.#bucketFor(input.query?.prefix ?? input.key), input.key);
    const search = canonicalQuery(input.query ?? {});
    const url = new URL(search ? `${path}?${search}` : path, this.#endpoint);
    const payloadHash = input.body ? sha256Hex(input.body) : emptySha256;
    const time = signingTime(this.#region);
    const { dateTime, scope } = time;

    const headersToSign: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": dateTime,
    };
    if (input.extraHeaders) {
      for (const [key, value] of Object.entries(input.extraHeaders)) {
        headersToSign[key.toLowerCase()] = value.trim();
      }
    }
    const sortedNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedNames.map((name) => `${name}:${headersToSign[name]}\n`).join("");
    const signedHeaders = sortedNames.join(";");
    const canonicalRequest = [
      input.method,
      path,
      search,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");
    const signature = this.#sign(canonicalRequest, time);
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.#accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const fetchHeaders: Record<string, string> = {
      ...input.extraHeaders,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": dateTime,
      authorization,
    };
    return this.#fetch(url, {
      method: input.method,
      headers: fetchHeaders,
      ...(input.body ? { body: new Uint8Array(input.body) } : {}),
      redirect: "error",
      signal: input.signal ? AbortSignal.any([timeout, input.signal]) : timeout,
    });
  }
  #bucketFor(key: string): string {
    if (key.startsWith("static/")) return this.#bucket;
    if (!this.#archiveBucket) throw new Error("Source archive storage is unavailable on this role");
    return this.#archiveBucket;
  }

  #sign(canonicalRequest: string, time: ReturnType<typeof signingTime>): string {
    const key = hmacSha256(
      hmacSha256(
        hmacSha256(hmacSha256(`AWS4${this.#secretAccessKey}`, time.date), this.#region),
        "s3",
      ),
      "aws4_request",
    );
    return hmacSha256(
      key,
      `AWS4-HMAC-SHA256\n${time.dateTime}\n${time.scope}\n${sha256Hex(canonicalRequest)}`,
    ).toString("hex");
  }
}

function signingTime(region: string) {
  const dateTime = new Date().toISOString().replace(/[-:]|\.\d{3}/gu, "");
  const date = dateTime.slice(0, 8);
  return { dateTime, date, scope: `${date}/${region}/s3/aws4_request` };
}

function canonicalQuery(query: Readonly<Record<string, string>>): string {
  return Object.keys(query)
    .sort()
    .map((key) => `${encodePathSegment(key)}=${encodePathSegment(query[key]!)}`)
    .join("&");
}

function parseListV2Xml(
  xml: string,
  expectedPrefix: string,
): {
  readonly keys: string[];
  readonly isTruncated: boolean;
  readonly nextContinuationToken?: string;
} {
  const keys: string[] = [];
  for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/gu)) {
    const decoded = decodeURIComponent(match[1]!);
    if (!decoded.startsWith(expectedPrefix)) continue;
    if (decoded.split("/").some((segment) => segment === "." || segment === "..")) continue;
    keys.push(decoded);
  }
  const isTruncated = /<IsTruncated>true<\/IsTruncated>/u.test(xml);
  const nextRaw = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/u.exec(xml)?.[1];
  const nextContinuationToken = nextRaw ? decodeURIComponent(nextRaw) : undefined;
  return {
    keys,
    isTruncated,
    ...(nextContinuationToken ? { nextContinuationToken } : {}),
  };
}

/** Deterministic in-memory object storage for unit & integration tests. */
export class MemoryObjectStorage implements ObjectStorage {
  readonly objects = new Map<string, StoredObject>();

  uploadUrl(key: string): string {
    return new URL(encodeKeyPath("archives", key), "https://r2.example.test").href;
  }

  async copy(source: string, destination: string): Promise<void> {
    const object = this.objects.get(source);
    if (!object) throw new Error("Uploaded archive not found");
    this.objects.set(destination, object);
  }

  async put(
    key: string,
    body: Uint8Array,
    options?: { readonly contentType?: string },
  ): Promise<void> {
    const copy = new Uint8Array(body);
    this.objects.set(key, {
      body: copy,
      contentType: options?.contentType ?? "application/octet-stream",
      etag: `"${sha256Hex(copy).slice(0, 16)}"`,
    });
  }

  async open(key: string, method: "GET" | "HEAD"): Promise<Response | null> {
    const item = this.objects.get(key);
    if (!item) return null;
    return new Response(method === "HEAD" ? null : new Uint8Array(item.body), {
      headers: {
        "content-type": item.contentType,
        "content-length": String(item.body.byteLength),
        ...(item.etag ? { etag: item.etag } : {}),
      },
    });
  }

  async get(key: string): Promise<StoredObject | null> {
    const item = this.objects.get(key);
    if (!item) return null;
    return {
      body: new Uint8Array(item.body),
      contentType: item.contentType,
      ...(item.etag ? { etag: item.etag } : {}),
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async deletePrefix(prefix: string): Promise<number> {
    let count = 0;
    for (const key of this.objects.keys()) {
      if (key.startsWith(prefix)) {
        this.objects.delete(key);
        count += 1;
      }
    }
    return count;
  }
}
