import { describe, expect, it } from "vitest";
import {
  decodeHostedAppDeployBody,
  encodeHostedAppDeployBody,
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

  it("round-trips binary length-prefixed deploy payloads", () => {
    const metadata = {
      appId: "app_11111111-1111-4111-8111-111111111111",
      name: "Erdos 617 Explorer",
      sourceVersion: 3,
      sourceSha256: "a".repeat(64),
      startCommand: "python3 -B server.py",
      persistentData: true,
      env: { WEBHOOK_URL: "https://example.test/hooks/v1/abc" },
    };
    const archive = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    const encoded = encodeHostedAppDeployBody(metadata, archive);
    const decoded = decodeHostedAppDeployBody(encoded);
    expect(decoded.metadata).toEqual(metadata);
    expect(Array.from(decoded.archive)).toEqual(Array.from(archive));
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
