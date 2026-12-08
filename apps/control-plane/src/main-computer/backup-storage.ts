import { createHash, createHmac } from "node:crypto";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";

/** One uploaded part's receipt, as storage answered its `PUT`. */
export interface UploadedPart {
  readonly partNumber: number;
  readonly etag: string;
}

export interface SignedRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

/**
 * Where Deployment backups are stored. The Host writes and reads the bytes itself through URLs the
 * Account signs; the Account only starts, completes, aborts and deletes.
 */
export interface DeploymentBackupStorage {
  beginUpload(key: string): Promise<string>;
  signPart(key: string, uploadId: string, partNumber: number, now: Date): SignedRequest;
  completeUpload(key: string, uploadId: string, parts: readonly UploadedPart[]): Promise<void>;
  /** The stored object's size, or undefined when there is none at `key`. */
  headObject(key: string): Promise<{ readonly sizeBytes: number } | undefined>;
  /** Succeeds when the upload is already gone. */
  abortUpload(key: string, uploadId: string): Promise<void>;
  signDownload(key: string, now: Date): SignedRequest;
  /** Succeeds when the object is already gone. */
  deleteObject(key: string): Promise<void>;
}

const signedUrlSeconds = 60 * 60;

export interface S3BackupStorageConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/**
 * S3-compatible object storage, path-style and SigV4-signed, as the Cloud Computer backup purge
 * reaches its buckets (`cloud-computers/backup-purge.ts`).
 */
export class S3BackupStorage implements DeploymentBackupStorage {
  readonly #config: S3BackupStorageConfig;
  readonly #fetch: typeof fetch;

  constructor(config: S3BackupStorageConfig, options: { readonly fetch?: typeof fetch } = {}) {
    const endpoint = new URL(config.endpoint);
    if (endpoint.protocol !== "https:" || endpoint.origin !== config.endpoint)
      throw new TypeError("Backup storage endpoint must be a bare HTTPS origin");
    this.#config = config;
    this.#fetch = options.fetch ?? fetch;
  }

  async beginUpload(key: string): Promise<string> {
    const xml = await this.#request("POST", key, { uploads: "" });
    const uploadId = /<UploadId>([^<]{1,1024})<\/UploadId>/u.exec(xml)?.[1];
    if (!uploadId) throw new Error("Backup storage did not start the upload");
    return decodeXml(uploadId);
  }

  signPart(key: string, uploadId: string, partNumber: number, now: Date): SignedRequest {
    return this.#presign("PUT", key, { partNumber: String(partNumber), uploadId }, now);
  }

  async completeUpload(key: string, uploadId: string, parts: readonly UploadedPart[]) {
    const body = `<CompleteMultipartUpload>${[...parts]
      .sort((left, right) => left.partNumber - right.partNumber)
      .map(
        (part) =>
          `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${encodeXml(part.etag)}</ETag></Part>`,
      )
      .join("")}</CompleteMultipartUpload>`;
    const xml = await this.#request("POST", key, { uploadId }, body);
    // S3 may answer 200 and still report the completion failed in the body.
    if (/<Error>/u.test(xml) || !/<CompleteMultipartUploadResult[\s>]/u.test(xml))
      throw new Error("Backup storage did not complete the upload");
  }

  async headObject(key: string): Promise<{ readonly sizeBytes: number } | undefined> {
    const response = await this.#send("HEAD", key, {});
    await response.body?.cancel();
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Deployment backup storage answered HTTP ${response.status}`);
    const sizeBytes = Number(response.headers.get("content-length"));
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
      throw new Error("Deployment backup storage answered no object size");
    return { sizeBytes };
  }

  async abortUpload(key: string, uploadId: string): Promise<void> {
    await this.#request("DELETE", key, { uploadId }, undefined, [404]);
  }

  signDownload(key: string, now: Date): SignedRequest {
    return this.#presign("GET", key, {}, now);
  }

  async deleteObject(key: string): Promise<void> {
    await this.#request("DELETE", key, {}, undefined, [404]);
  }

  #path(key: string): string {
    return `/${encode(this.#config.bucket)}/${key.split("/").map(encode).join("/")}`;
  }

  #scope(now: Date) {
    const dateTime = now.toISOString().replace(/[-:]|\.\d{3}/gu, "");
    const date = dateTime.slice(0, 8);
    const scope = `${date}/${this.#config.region}/s3/aws4_request`;
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.#config.secretAccessKey}`, date), this.#config.region), "s3"),
      "aws4_request",
    );
    return { dateTime, scope, signingKey };
  }

  #presign(
    method: "GET" | "PUT",
    key: string,
    query: Readonly<Record<string, string>>,
    now: Date,
  ): SignedRequest {
    const path = this.#path(key);
    const url = new URL(path, this.#config.endpoint);
    const { dateTime, scope, signingKey } = this.#scope(now);
    const parameters: Record<string, string> = {
      ...query,
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.#config.accessKeyId}/${scope}`,
      "X-Amz-Date": dateTime,
      "X-Amz-Expires": String(signedUrlSeconds),
      "X-Amz-SignedHeaders": "host",
    };
    const search = canonicalQuery(parameters);
    const request = `${method}\n${path}\n${search}\nhost:${url.host}\n\nhost\nUNSIGNED-PAYLOAD`;
    const signature = hmac(
      signingKey,
      `AWS4-HMAC-SHA256\n${dateTime}\n${scope}\n${hash(request)}`,
    ).toString("hex");
    return {
      url: `${url.origin}${path}?${search}&X-Amz-Signature=${signature}`,
      headers: {},
      expiresAt: new Date(now.getTime() + signedUrlSeconds * 1_000),
    };
  }

  async #request(
    method: "POST" | "DELETE",
    key: string,
    query: Readonly<Record<string, string>>,
    body?: string,
    tolerated: readonly number[] = [],
  ): Promise<string> {
    const signal = AbortSignal.timeout(15_000);
    const response = await this.#send(method, key, query, body, signal);
    if (!response.ok) {
      await response.body?.cancel();
      if (tolerated.includes(response.status)) return "";
      throw new Error(`Deployment backup storage answered HTTP ${response.status}`);
    }
    return new TextDecoder().decode(
      await readBoundedResponse(response, { maximumBytes: 64 * 1024, signal }),
    );
  }

  async #send(
    method: "POST" | "DELETE" | "HEAD",
    key: string,
    query: Readonly<Record<string, string>>,
    body?: string,
    signal: AbortSignal = AbortSignal.timeout(15_000),
  ): Promise<Response> {
    const path = this.#path(key);
    const search = canonicalQuery(query);
    const url = new URL(`${path}${search ? `?${search}` : ""}`, this.#config.endpoint);
    const { dateTime, scope, signingKey } = this.#scope(new Date());
    const payloadHash = hash(body ?? "");
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const request = `${method}\n${path}\n${search}\nhost:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${dateTime}\n\n${signedHeaders}\n${payloadHash}`;
    const signature = hmac(
      signingKey,
      `AWS4-HMAC-SHA256\n${dateTime}\n${scope}\n${hash(request)}`,
    ).toString("hex");
    return this.#fetch(url, {
      method,
      headers: {
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": dateTime,
        authorization: `AWS4-HMAC-SHA256 Credential=${this.#config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
        ...(body === undefined ? {} : { "content-type": "application/xml" }),
      },
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal,
    });
  }
}

/**
 * In-memory storage for tests and development: signed URLs name the upload and part, and
 * `put`/`get` stand in for the Host's own requests to them.
 */
export class MemoryBackupStorage implements DeploymentBackupStorage {
  readonly objects = new Map<string, Buffer>();
  readonly uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  #next = 0;
  failNext: "complete" | "abort" | "delete" | undefined;

  async beginUpload(key: string): Promise<string> {
    const uploadId = `upload-${++this.#next}`;
    this.uploads.set(uploadId, { key, parts: new Map() });
    return uploadId;
  }

  signPart(key: string, uploadId: string, partNumber: number, now: Date): SignedRequest {
    return {
      url: `https://storage.test.invalid/${key}?uploadId=${uploadId}&partNumber=${partNumber}`,
      headers: {},
      expiresAt: new Date(now.getTime() + signedUrlSeconds * 1_000),
    };
  }

  /** The Host's `PUT` of one part; answers its ETag. */
  put(url: string, bytes: Buffer): string {
    const parsed = new URL(url);
    const upload = this.uploads.get(parsed.searchParams.get("uploadId")!);
    if (!upload) throw new Error("No such upload");
    upload.parts.set(Number(parsed.searchParams.get("partNumber")), bytes);
    return `"${hash(bytes)}"`;
  }

  async completeUpload(key: string, uploadId: string, parts: readonly UploadedPart[]) {
    this.#fail("complete");
    const upload = this.uploads.get(uploadId);
    if (!upload || upload.key !== key) throw new Error("No such upload");
    const bytes = parts.map((part) => {
      const stored = upload.parts.get(part.partNumber);
      if (!stored || `"${hash(stored)}"` !== part.etag) throw new Error("Part does not match");
      return stored;
    });
    this.objects.set(key, Buffer.concat(bytes));
    this.uploads.delete(uploadId);
  }

  async headObject(key: string): Promise<{ readonly sizeBytes: number } | undefined> {
    const object = this.objects.get(key);
    return object && { sizeBytes: object.byteLength };
  }

  async abortUpload(_key: string, uploadId: string): Promise<void> {
    this.#fail("abort");
    this.uploads.delete(uploadId);
  }

  signDownload(key: string, now: Date): SignedRequest {
    return {
      url: `https://storage.test.invalid/${key}`,
      headers: {},
      expiresAt: new Date(now.getTime() + signedUrlSeconds * 1_000),
    };
  }

  /** The Host's `GET` of a signed download URL. */
  get(url: string): Buffer | undefined {
    return this.objects.get(new URL(url).pathname.slice(1));
  }

  async deleteObject(key: string): Promise<void> {
    this.#fail("delete");
    this.objects.delete(key);
  }

  #fail(operation: "complete" | "abort" | "delete") {
    if (this.failNext !== operation) return;
    this.failNext = undefined;
    throw new Error(`Storage ${operation} failed`);
  }
}

const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string) =>
  createHmac("sha256", key).update(value).digest();

function canonicalQuery(query: Readonly<Record<string, string>>): string {
  return Object.keys(query)
    .sort()
    .map((key) => `${encode(key)}=${encode(query[key]!)}`)
    .join("&");
}

function encodeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/gu, '"')
    .replace(/&gt;/gu, ">")
    .replace(/&lt;/gu, "<")
    .replace(/&amp;/gu, "&");
}
