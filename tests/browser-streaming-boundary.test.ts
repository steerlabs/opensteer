import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HostCapabilitySchema } from "../packages/deployment-authority/src/authority.js";
import { MEDIA_WIRE_VERSION, MediaRecordType } from "../packages/media/src/wire.js";
import {
  BrowserClientMessageSchema,
  BrowserRuntimeServerMessageSchema,
  BrowserRuntimeSnapshotSchema,
  BrowserServerMessageSchema,
  BrowserViewerSnapshotSchema,
} from "../packages/protocol/src/browser.js";
import {
  BrowserRelayToHostMessageSchema,
  HostToBrowserRelayMessageSchema,
} from "../packages/protocol/src/browser-relay.js";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

/**
 * Browser streaming has one picture path (`/v1/media`, `packages/media`), one
 * flow control, and zero capability or version negotiation.
 *
 * History: three picture systems (legacy control-socket JPEG frames, #762 video
 * frames, and #788 `/v1/media` behind capability fallbacks) accumulated on main
 * and were collapsed back to one path in #794. These guards fail if one of those
 * shapes comes back under the names they used: a frame, video, picture, poster or
 * screencast message type or payload field in the control-socket wire schemas
 * (read from the schemas themselves, not their source text), a browser media
 * capability, or a versioned media or video route. They are deny-lists, so a
 * picture variant under a new name (`browser.tile` with a `png` string) or a
 * route under another path passes; the control schemas change too often to pin
 * their message types, and clipboard parts legitimately carry image bytes.
 */

/** Files that must name `mediaPlaneVersion`, and why none of them branch on it. */
const allowedMediaPlaneVersion: Readonly<Record<string, string>> = {
  "apps/host/src/browser/browser-service.ts":
    "emits `mediaPlaneVersion: 1` unconditionally so apps inside the personal wire window stay on `/v1/media`",
  "packages/protocol/src/browser.ts":
    "keeps `mediaPlaneVersion: z.literal(1).optional()` on `HostedBrowserSessionSchema` for personal wire compatibility",
};

/** Production boundary files that open, route, or serve `/v1/media` or `/internal/v1/media`. */
const allowedMediaRouteLiterals: Readonly<Record<string, string>> = {
  "apps/desktop/src/connections/host-transport.ts":
    "Desktop Main bridges `/v1/media` binary frames to the renderer over MessagePort",
  "apps/host/src/media/media-routes.ts":
    "Host serves the viewer `/v1/media` downlink and Runner `/internal/v1/media` uplink",
  "packages/protocol/src/host-routes.ts":
    "Shared Host internal route table naming `/internal/v1/media`",
  "apps/mobile/modules/iphone-apps/ios/Adapters/IphoneExecutorRuntime.swift":
    "iOS native phone-browser uplink opens `/internal/v1/media` with a ticket",
  "apps/mobile/modules/phone-connection/android/src/main/java/com/opensteer/phoneconnection/PhoneConnectionRuntime.kt":
    "Android native phone-browser uplink opens `/internal/v1/media` with a ticket",
  "apps/mobile/src/browser/media-host-registry.ts":
    "mobile builds the authenticated `/v1/media` URL for the native media surface",
  "packages/browser-runtime-core/src/server.ts":
    "Browser Runtime serves its loopback `/v1/media` producer pipe",
  "packages/client/src/host/host-session-client.ts":
    "HostClient constructs the viewer `/v1/media` WebSocket URL",
  "packages/runner-client/src/browser-bridge.ts":
    "Runner opens the Browser Runtime loopback `/v1/media` producer pipe",
  "packages/runner-client/src/media-uplink.ts":
    "Runner opens the persistent `/internal/v1/media` binary uplink to the Host",
};

const outOfScope =
  /(?:\/scripts\/|\/mock\/|\/node_modules\/|\.test\.tsx?$|\.test-support\.tsx?$|test-support\/|\/__tests__\/|\/tests\/|\/Tests\/|\.e2e\.)/u;

function productionSources(): string[] {
  const roots = [
    ...readdirSync(path.join(repositoryRoot, "apps")).flatMap((app) =>
      ["src", "modules"].map((folder) => `apps/${app}/${folder}`),
    ),
    ...readdirSync(path.join(repositoryRoot, "packages")).map((name) => `packages/${name}/src`),
  ];
  const files: string[] = [];
  for (const directory of roots) {
    const absolute = path.join(repositoryRoot, directory);
    if (!existsSync(absolute)) continue;
    for (const entry of readdirSync(absolute, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:tsx?|mts|kt|swift)$/u.test(entry.name)) continue;
      const relative = path
        .relative(repositoryRoot, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join("/");
      if (!outOfScope.test(relative)) files.push(relative);
    }
  }
  return files.sort();
}

const forbiddenControlType =
  /(?:^|\.)(?:frame|video|picture|poster|screencast)(?:\.|$)|^stream\.(?:ack|start|stop|credit|window)$|^cursor\.query$/u;

const forbiddenControlFields = new Set([
  "consumedWatermark",
  "frameBase64",
  "frameBytes",
  "frameData",
  "frameSequence",
  "frameWindow",
  "h264",
  "imageBase64",
  "jpegBase64",
  "mediaCodec",
  "nalu",
  "pictureBytes",
  "pictureData",
  "screencast",
  "videoCodec",
  "videoData",
  "videoVersion",
]);

const forbiddenSnapshotFields = new Set([
  ...forbiddenControlFields,
  "mediaPlaneVersion",
  "mediaVersion",
]);

/** Collects every `type` literal and property name reachable in a Zod schema's JSON Schema. */
function inspectWireSchema(schema: z.ZodType): {
  readonly types: readonly string[];
  readonly fields: readonly string[];
} {
  const root = z.toJSONSchema(schema, { unrepresentable: "any" });
  const types = new Set<string>();
  const fields = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const record = node as Record<string, unknown>;
    const properties = record["properties"];
    if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
      for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
        fields.add(key);
        if (key === "type" && typeof value === "object" && value !== null) {
          const typeNode = value as Record<string, unknown>;
          if (typeof typeNode["const"] === "string") types.add(typeNode["const"]);
          if (Array.isArray(typeNode["enum"])) {
            for (const entry of typeNode["enum"]) {
              if (typeof entry === "string") types.add(entry);
            }
          }
        }
        walk(value);
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (key !== "properties") walk(value);
    }
  };
  walk(root);
  return { types: [...types].sort(), fields: [...fields].sort() };
}

const forbiddenCapability =
  /^browser-(?:media|video|frame|picture|raster|capture-region|stream)(?:-|$)/u;

const retiredCapabilityLiteral =
  /\bbrowser-(?:media|frame-window|raster-demand|capture-region)-v\d+\b/u;

const mediaRouteLiteral = /["']\/(?:internal\/)?v1\/media["']/u;

const secondPictureRoute = /["']\/(?:internal\/)?(?:v[2-9]\/media|v\d+\/(?:browser\/)?video)["']/u;

describe("browser streaming boundary", () => {
  const sources = productionSources();
  const texts = new Map(
    sources.map((file) => [file, readFileSync(path.join(repositoryRoot, file), "utf8")]),
  );

  it("keeps pictures and legacy frame flow control off the control socket schemas", () => {
    const schemas = [
      ["BrowserServerMessageSchema", BrowserServerMessageSchema],
      ["BrowserRuntimeServerMessageSchema", BrowserRuntimeServerMessageSchema],
      ["BrowserClientMessageSchema", BrowserClientMessageSchema],
      ["BrowserRelayToHostMessageSchema", BrowserRelayToHostMessageSchema],
      ["HostToBrowserRelayMessageSchema", HostToBrowserRelayMessageSchema],
    ] as const;

    const violations: string[] = [];
    for (const [name, schema] of schemas) {
      const { types, fields } = inspectWireSchema(schema);
      expect(types.length, name).toBeGreaterThan(0);
      for (const type of types) {
        if (forbiddenControlType.test(type)) violations.push(`${name}: type ${type}`);
      }
      for (const field of fields) {
        if (forbiddenControlFields.has(field)) violations.push(`${name}: field ${field}`);
      }
    }

    for (const [name, schema] of [
      ["BrowserViewerSnapshotSchema", BrowserViewerSnapshotSchema],
      ["BrowserRuntimeSnapshotSchema", BrowserRuntimeSnapshotSchema],
    ] as const) {
      const { fields } = inspectWireSchema(schema);
      for (const field of fields) {
        if (forbiddenSnapshotFields.has(field)) violations.push(`${name}: field ${field}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("advertises no browser picture, video, or frame-window capability flags", () => {
    const negotiated = HostCapabilitySchema.options.filter((capability) =>
      forbiddenCapability.test(capability),
    );
    expect(negotiated).toEqual([]);

    const retiredMentions = sources.filter((file) =>
      retiredCapabilityLiteral.test(texts.get(file)!),
    );
    expect(retiredMentions).toEqual([]);
  });

  it("never lets clients, runtimes, or runners read or branch on mediaPlaneVersion", () => {
    const spelling = sources.filter((file) => texts.get(file)!.includes("mediaPlaneVersion"));
    expect(spelling.filter((file) => !(file in allowedMediaPlaneVersion))).toEqual([]);
    expect(
      Object.keys(allowedMediaPlaneVersion).filter((file) => !spelling.includes(file)),
    ).toEqual([]);

    // The Host emits `mediaPlaneVersion: 1` unconditionally; never branch on or emit another value.
    const hostService = texts.get("apps/host/src/browser/browser-service.ts")!;
    const matches = [...hostService.matchAll(/mediaPlaneVersion[^\n]*/gu)].map((m) => m[0].trim());
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.every((line) => line === "mediaPlaneVersion: 1,")).toBe(true);
  });

  it("routes browser pictures only through the one binary media plane and its boundary files", () => {
    expect(MEDIA_WIRE_VERSION).toBe(1);
    expect(Object.keys(MediaRecordType).sort()).toEqual([
      "ACK",
      "CLOSE",
      "CONFIG",
      "FRAME",
      "KEYREQ",
      "OPEN",
      "POSTER",
      "RATE",
      "STATE",
      "SUBSCRIBE",
      "UNSUBSCRIBE",
    ]);

    const spelling = sources.filter((file) => mediaRouteLiteral.test(texts.get(file)!));
    expect(spelling.filter((file) => !(file in allowedMediaRouteLiterals))).toEqual([]);
    expect(
      Object.keys(allowedMediaRouteLiterals).filter((file) => !spelling.includes(file)),
    ).toEqual([]);

    const extraRoutes = sources.filter((file) => secondPictureRoute.test(texts.get(file)!));
    expect(extraRoutes).toEqual([]);
  });

  it("keeps the control-socket client free of picture decoding and frame payloads", () => {
    const watch = texts.get("packages/client/src/host/browser-watch.ts")!;
    expect(watch).not.toMatch(
      /\b(?:ImageBitmap|VideoDecoder|OffscreenCanvas|createObjectURL|Uint8Array)\b|data:image\//u,
    );
    expect(
      existsSync(path.join(repositoryRoot, "packages/client/src/host/browser-last-picture.ts")),
    ).toBe(false);
    expect(existsSync(path.join(repositoryRoot, "packages/media/src/ring.ts"))).toBe(false);
  });

  it("catches reintroduced legacy frame schemas and capability strings in isolation", () => {
    const legacyFrame = z.strictObject({
      type: z.literal("browser.frame"),
      imageBase64: z.string(),
      frameWindow: z.number(),
    });
    const inspected = inspectWireSchema(legacyFrame);
    expect(inspected.types.filter((t) => forbiddenControlType.test(t))).toEqual(["browser.frame"]);
    expect(inspected.fields.filter((f) => forbiddenControlFields.has(f))).toEqual([
      "frameWindow",
      "imageBase64",
    ]);
    expect(forbiddenCapability.test("browser-media-v1")).toBe(true);
    expect(forbiddenCapability.test("browser-frame-window-v1")).toBe(true);
    expect(forbiddenCapability.test("browser-passkeys-v1")).toBe(false);
    expect(retiredCapabilityLiteral.test('caps.includes("browser-media-v1")')).toBe(true);
    expect(secondPictureRoute.test('const path = "/v2/media";')).toBe(true);
  });
});
