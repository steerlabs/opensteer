import { describe, expect, it } from "vitest";
import { validateJsonSchema } from "../packages/shared/src/jsonSchemaValidation.js";
import { getDeviceDefinition as getIntegrationDefinition } from "../packages/integration-catalog/src/devices.js";
import { parseComputerAppConfig } from "../packages/integration-core/src/computer-app.js";

function config(id: string) {
  const definition = getIntegrationDefinition(id);
  expect(definition, `${id} must be in the real catalog`).toBeDefined();
  return parseComputerAppConfig(definition!);
}

describe("What an iPhone has of its own", () => {
  it("has the tools of the Mac's plugin for Calendar, Contacts and Reminders, and belongs to the phone", () => {
    for (const id of ["calendar", "contacts", "reminders"]) {
      const { platforms, operations } = config(id);
      expect(platforms).toEqual(["ios"]);
      const plugin = config(`apple-${id}`);
      expect(plugin.platforms).toEqual(["darwin"]);
      expect(operations).toEqual(plugin.operations);
    }
    for (const id of ["location", "photos"]) {
      const { platforms, operations } = config(id);
      expect(platforms).toEqual(["ios"]);
      for (const operation of operations) expect(operation.effect).toBe("read");
    }
  });

  it("bounds location freshness and exposes accuracy without a write or background tool", () => {
    const provider = config("location");
    expect(provider.operations.map(({ name }) => name)).toEqual(["current_location"]);
    const operation = provider.operations[0]!;
    for (const input of [{}, { maxAgeSeconds: 0 }, { maxAgeSeconds: 300 }])
      expect(validateJsonSchema(operation.inputSchema, input)).toEqual([]);
    for (const input of [
      { maxAgeSeconds: -1 },
      { maxAgeSeconds: 301 },
      { maxAgeSeconds: 1.5 },
      { background: true },
    ])
      expect(validateJsonSchema(operation.inputSchema, input).length).toBeGreaterThan(0);
    const fix = {
      latitude: 40,
      longitude: -74,
      horizontalAccuracyMeters: 1000,
      capturedAt: "2026-10-28T12:00:00Z",
      accuracy: "approximate",
    };
    expect(validateJsonSchema(operation.outputSchema!, fix)).toEqual([]);
    expect(
      validateJsonSchema(operation.outputSchema!, { ...fix, latitude: 91 }).length,
    ).toBeGreaterThan(0);
  });

  it("offers bounded metadata pages and excludes photo bytes and location", () => {
    const provider = config("photos");
    expect(provider.operations.map(({ name }) => name)).toEqual(["list_assets", "list_albums"]);
    const operation = provider.operations[0]!;
    expect(
      validateJsonSchema(operation.inputSchema, { limit: 100, mediaKinds: ["live-photo"] }),
    ).toEqual([]);
    for (const input of [
      { limit: 101 },
      { cursor: "x".repeat(2049) },
      { download: true },
      { mediaKinds: ["audio"] },
    ])
      expect(validateJsonSchema(operation.inputSchema, input).length).toBeGreaterThan(0);
    const asset = {
      id: "asset-1",
      createdAt: null,
      modifiedAt: null,
      mediaKind: "image",
      width: 100,
      height: 100,
      durationSeconds: null,
      favorite: false,
    };
    const page = { scope: "selected", assets: [asset], nextCursor: null };
    expect(validateJsonSchema(operation.outputSchema!, page)).toEqual([]);
    for (const forbidden of [{ bytes: "aGVsbG8=" }, { latitude: 40 }, { filename: "IMG.jpg" }])
      expect(
        validateJsonSchema(operation.outputSchema!, {
          ...page,
          assets: [{ ...asset, ...forbidden }],
        }).length,
      ).toBeGreaterThan(0);
    expect(
      validateJsonSchema(operation.outputSchema!, {
        ...page,
        assets: Array.from({ length: 101 }, () => asset),
      }).length,
    ).toBeGreaterThan(0);
  });

  it("accepts bounded album cursors large enough for a non-ASCII title", () => {
    const operation = config("photos").operations.find(({ name }) => name === "list_albums")!;
    const title = "相".repeat(256);
    const cursor = Buffer.from(
      JSON.stringify({ v: 1, q: "a".repeat(64), at: title, id: "album-1" }),
    ).toString("base64url");
    expect(cursor.length).toBeGreaterThan(512);
    expect(validateJsonSchema(operation.inputSchema, { cursor })).toEqual([]);
    expect(
      validateJsonSchema(operation.outputSchema!, {
        scope: "selected",
        albums: [{ id: "album-1", title, assetCount: 1 }],
        nextCursor: cursor,
      }),
    ).toEqual([]);
    expect(
      validateJsonSchema(operation.outputSchema!, {
        scope: "selected",
        albums: [{ id: "emoji", title: "👩🏽‍💻".repeat(36), assetCount: 1 }],
        nextCursor: null,
      }),
    ).toEqual([]);
    expect(
      validateJsonSchema(operation.outputSchema!, {
        scope: "selected",
        albums: [{ id: "emoji", title: "👩🏽‍💻".repeat(37), assetCount: 1 }],
        nextCursor: null,
      }).length,
    ).toBeGreaterThan(0);
  });
});
