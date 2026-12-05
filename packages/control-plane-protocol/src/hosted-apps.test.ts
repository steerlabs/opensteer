import { describe, expect, it } from "vitest";
import {
  HostedAppDeployRequestSchema,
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
});
