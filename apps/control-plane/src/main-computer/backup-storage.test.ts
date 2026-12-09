import { describe, expect, it } from "vitest";
import { S3BackupStorage } from "./backup-storage.js";

const config = {
  endpoint: "https://storage.example.test",
  region: "auto",
  bucket: "opensteer-backups",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret",
};

function recording(answers: readonly Response[]) {
  const requests: { url: string; method: string; body: string | undefined }[] = [];
  let next = 0;
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return answers[next++]!;
  }) as typeof globalThis.fetch;
  return { requests, fetch };
}

describe("S3 backup storage", () => {
  it("signs part uploads and downloads path-style for one hour", () => {
    const storage = new S3BackupStorage(config);
    const now = new Date("2026-12-07T12:00:00.000Z");
    const part = storage.signPart("deployment-backups/acct_1/dep_1/dbk_1", "up/1", 3, now);
    const url = new URL(part.url);
    expect(url.origin).toBe(config.endpoint);
    expect(url.pathname).toBe("/opensteer-backups/deployment-backups/acct_1/dep_1/dbk_1");
    expect(url.searchParams.get("partNumber")).toBe("3");
    expect(url.searchParams.get("uploadId")).toBe("up/1");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-Date")).toBe("20261207T120000Z");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/u);
    expect(part.expiresAt).toEqual(new Date("2026-12-07T13:00:00.000Z"));
    const download = new URL(storage.signDownload("a/b", now).url);
    expect(download.searchParams.has("uploadId")).toBe(false);
  });

  it("starts, completes and tolerates an already-gone upload or object", async () => {
    const { requests, fetch } = recording([
      new Response(
        "<InitiateMultipartUploadResult><UploadId>abc&amp;1</UploadId></InitiateMultipartUploadResult>",
      ),
      new Response("<CompleteMultipartUploadResult><ETag>x</ETag></CompleteMultipartUploadResult>"),
      new Response("", { status: 404 }),
      new Response("", { status: 404 }),
    ]);
    const storage = new S3BackupStorage(config, { fetch });
    await expect(storage.beginUpload("k")).resolves.toBe("abc&1");
    expect(requests[0]!.url).toBe("https://storage.example.test/opensteer-backups/k?uploads=");
    await storage.completeUpload("k", "abc&1", [
      { partNumber: 2, etag: '"two"' },
      { partNumber: 1, etag: '"one"' },
    ]);
    expect(requests[1]!.body).toBe(
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;one&quot;</ETag></Part><Part><PartNumber>2</PartNumber><ETag>&quot;two&quot;</ETag></Part></CompleteMultipartUpload>",
    );
    await storage.abortUpload("k", "abc&1");
    await storage.deleteObject("k");
    expect(requests.map((request) => request.method)).toEqual(["POST", "POST", "DELETE", "DELETE"]);
  });

  it("treats a completion S3 reports as failed in a 200 body as failed", async () => {
    const { fetch } = recording([
      new Response("<Error><Code>InternalError</Code></Error>"),
      new Response("", { status: 500 }),
    ]);
    const storage = new S3BackupStorage(config, { fetch });
    await expect(storage.completeUpload("k", "u", [{ partNumber: 1, etag: "e" }])).rejects.toThrow(
      "did not complete",
    );
    await expect(storage.deleteObject("k")).rejects.toThrow("HTTP 500");
  });

  it("reads a stored object's size, and nothing when there is none", async () => {
    const { requests, fetch } = recording([
      new Response(null, { status: 200, headers: { "content-length": "48" } }),
      new Response(null, { status: 404 }),
      new Response(null, { status: 503 }),
    ]);
    const storage = new S3BackupStorage(config, { fetch });
    await expect(storage.headObject("a/b")).resolves.toEqual({ sizeBytes: 48 });
    await expect(storage.headObject("a/b")).resolves.toBeUndefined();
    await expect(storage.headObject("a/b")).rejects.toThrow("HTTP 503");
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ["HEAD", "https://storage.example.test/opensteer-backups/a/b"],
      ["HEAD", "https://storage.example.test/opensteer-backups/a/b"],
      ["HEAD", "https://storage.example.test/opensteer-backups/a/b"],
    ]);
  });

  it("refuses an endpoint that is not a bare HTTPS origin", () => {
    expect(
      () => new S3BackupStorage({ ...config, endpoint: "http://storage.example.test" }),
    ).toThrow();
    expect(
      () => new S3BackupStorage({ ...config, endpoint: "https://storage.example.test/path" }),
    ).toThrow();
  });
});
