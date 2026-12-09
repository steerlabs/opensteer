import { describe, expect, it } from "vitest";
import {
  CancelHostedAppRequestSchema,
  CancelHostedAppResponseSchema,
  HostedAppDeployRequestSchema,
  HostedAppOperationStatusSchema,
  HostedAppSummarySchema,
  hostedAppOperationPath,
  HostedAppUploadRequestSchema,
  hostedAppMaxArchiveBytes,
  hostedAppShareLink,
  normalizePortableStartCommand,
} from "./hosted-apps.js";

describe("control-plane-protocol hosted-apps", () => {
  it("normalizes macOS local interpreter paths into portable Linux commands", () => {
    expect(normalizePortableStartCommand("/opt/homebrew/bin/python3 -B server.py")).toBe(
      "python3 -B server.py",
    );
    expect(normalizePortableStartCommand("/opt/homebrew/bin/python3.12 -m http.server")).toBe(
      "python3 -m http.server",
    );
    expect(
      normalizePortableStartCommand(
        "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3 app.py",
      ),
    ).toBe("python3 app.py");
    expect(normalizePortableStartCommand("/usr/local/bin/node dist/server.js")).toBe(
      "node dist/server.js",
    );
    expect(normalizePortableStartCommand("python3 -B server.py")).toBe("python3 -B server.py");
    expect(normalizePortableStartCommand("./bin/custom-server --port 8000")).toBe(
      "./bin/custom-server --port 8000",
    );
  });

  it("validates deploy metadata and bounds direct archive uploads", () => {
    const serverMetadata = {
      kind: "server" as const,
      appId: "app_11111111-1111-4111-8111-111111111111",
      name: "Erdos 617 Explorer",
      sourceVersion: 3,
      sourceSha256: "a".repeat(64),
      startCommand: "python3 -B server.py",
      persistentData: true,
      env: { WEBHOOK_URL: "https://example.test/hooks/v1/abc" },
    };
    const uploadId = "22222222-2222-4222-8222-222222222222";
    expect(
      HostedAppDeployRequestSchema.parse({ metadata: serverMetadata, uploadId }).metadata,
    ).toEqual(serverMetadata);

    const staticMetadata = {
      kind: "static" as const,
      appId: "app_11111111-1111-4111-8111-111111111111",
      name: "Static Report",
      sourceVersion: 1,
      sourceSha256: "b".repeat(64),
    };
    expect(
      HostedAppDeployRequestSchema.parse({ metadata: staticMetadata, uploadId }).metadata,
    ).toEqual(staticMetadata);
    const hostedAppId = "had_22222222-2222-4222-8222-222222222222";
    expect(
      HostedAppUploadRequestSchema.safeParse({ hostedAppId, sizeBytes: hostedAppMaxArchiveBytes })
        .success,
    ).toBe(true);
    expect(
      HostedAppUploadRequestSchema.safeParse({
        hostedAppId,
        sizeBytes: hostedAppMaxArchiveBytes + 1,
      }).success,
    ).toBe(false);
  });

  it("formats hosted share links using the opensteer-share parameter", () => {
    expect(
      hostedAppShareLink(
        "https://abc123def4567890.apps.example.test",
        "22222222-2222-4222-8222-222222222222",
        "macToken",
      ),
    ).toBe(
      "https://abc123def4567890.apps.example.test/?opensteer-share=22222222-2222-4222-8222-222222222222.macToken",
    );
  });

  it("names one attempt by the Home's operation ID, in deploys, cancels, status and summaries", () => {
    const operationId = "22222222-2222-4222-8222-222222222222";
    const metadata = {
      kind: "static" as const,
      appId: "app_11111111-1111-4111-8111-111111111111",
      name: "Notes",
      sourceVersion: 1,
      sourceSha256: "a".repeat(64),
      operationId,
    };
    const uploadId = "33333333-3333-4333-8333-333333333333";
    expect(HostedAppDeployRequestSchema.parse({ metadata, uploadId }).metadata.operationId).toBe(
      operationId,
    );
    // A Home that names no attempt still deploys.
    const { operationId: _omitted, ...unnamed } = metadata;
    expect(HostedAppDeployRequestSchema.safeParse({ metadata: unnamed, uploadId }).success).toBe(
      true,
    );
    expect(
      HostedAppDeployRequestSchema.safeParse({
        metadata: { ...metadata, operationId: "not-an-id" },
        uploadId,
      }).success,
    ).toBe(false);
    expect(CancelHostedAppRequestSchema.parse({ operationId })).toEqual({ operationId });
    expect(hostedAppOperationPath(metadata.appId, operationId)).toBe(
      `/v1/apps/${metadata.appId}/operations/${operationId}`,
    );

    const status = {
      operationId,
      state: "cancelled",
      terminal: true,
      live: false,
      kind: null,
      sourceVersion: null,
      sourceSha256: null,
      cancelling: false,
      failure: null,
      createdAt: "2026-12-05T00:00:00.000Z",
      finishedAt: "2026-12-05T00:00:00.000Z",
    };
    expect(HostedAppOperationStatusSchema.parse(status)).toEqual(status);
    // A release's earlier cancel answer, without the named attempt, still reads.
    expect(
      CancelHostedAppResponseSchema.parse({ cancelled: false, removed: true, hostedApp: null }),
    ).toEqual({ cancelled: false, removed: true, hostedApp: null });

    const summary = HostedAppSummarySchema.parse({
      hostedAppId: "had_44444444-4444-4444-8444-444444444444",
      appId: metadata.appId,
      name: "Notes",
      appKey: "abcdefghijklmnop1234",
      kind: "static",
      status: "live",
      url: "https://abcdefghijklmnop1234.opensteerapp.test",
      live: {
        sourceVersion: 1,
        deployedAt: "2026-12-05T00:00:00.000Z",
        operationId,
        sourceSha256: "a".repeat(64),
      },
      operation: null,
      failure: null,
      persistentData: false,
      envKeys: [],
      unsharedAt: null,
      cleanupAt: null,
      archivedAt: null,
      updatedAt: "2026-12-05T00:00:00.000Z",
      access: [],
    });
    expect(summary.live).toMatchObject({ operationId, sourceSha256: "a".repeat(64) });
  });
});
