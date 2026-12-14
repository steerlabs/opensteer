import { readFileSync, writeFileSync } from "node:fs";
import {
  HostDescriptorSchema,
  existingApiGaps,
  releasedApiGaps,
  releasedApis,
  type ReleasedApi,
  hostApiVersion,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HostToClientMessageSchema } from "./client.js";
import { PersonalResourceDataSchema } from "./resources.js";
import { TabCommandSchema, TabViewerSchema } from "./tabs.js";
import { ScopedClientMessageSchema, ScopedHostMessageSchema } from "./personal-sync.js";
import { hostApi, hostFeatureCapabilities } from "./host-api.js";
import {
  AgentBrowserSessionSummarySchema,
  BrowserAttachTicketClaimsSchema,
  BrowserBridgeAttachedSchema,
  BrowserPoolReportSchema,
  HostedBrowserSessionSchema,
  PooledBrowserAttachTicketClaimsSchema,
} from "./browser.js";
import {
  json,
  wireUnionMembers,
  same,
  surfaceBreaks,
  type JsonSchema,
  type Wire,
} from "./wire-compatibility.test-support.js";

interface PersonalWire extends Wire {
  readonly minimumHostApiVersion: number;
}

const baselinePath = new URL("./personal-wire.baseline.json", import.meta.url);
const updateVariable = "OPENSTEER_UPDATE_PERSONAL_WIRE";

/**
 * Realtime frame types a Host sends only to subscribers that asked for them,
 * so a reader from before them never receives one. Every other new frame type
 * would reach an app that cannot read it.
 */
// Sent only after a client.workspace binding on an attached workspace-v1 socket.
const optInFrames = new Set<string>(["host.workspace"]);

const retiredHostFrames = new Set([
  "host.events",
  "host.live",
  "host.snapshot",
  "host.synchronized",
  "host.resync-required",
  "host.node-watched",
  "host.tabs",
  "host.thread-visits",
  "host.machines.changed",
  "host.browser-sessions-changed",
  "host.requests-changed",
  "host.tasks-changed",
]);

function personalWire(): PersonalWire {
  const commandOptions = (union: z.ZodType, surface: "input" | "output") => {
    const byType = new Map<string, z.ZodType[]>();
    const collect = (schema: z.ZodType): void => {
      const [type] = schema._zod.propValues?.type ?? [];
      if (typeof type !== "string") return;
      const options = byType.get(type) ?? [];
      options.push(schema);
      byType.set(type, options);
    };
    for (const schema of wireUnionMembers(union)) collect(schema);
    return Object.fromEntries(
      [...byType].map(([type, options]) => [
        `command ${type}`,
        options.length === 1
          ? json(options[0]!)
          : surface === "input"
            ? { anyOf: options.map(json) }
            : { oneOf: options.map(json) },
      ]),
    );
  };
  const rpcs = Object.entries(hostApi).filter(([name]) => name !== "commands.dispatch");
  const frames = (union: z.ZodDiscriminatedUnion, prefix: string) =>
    Object.fromEntries(
      union.options.map((option) => [
        `${prefix} ${String(option._zod.propValues?.type?.values().next().value)}`,
        json(option),
      ]),
    );
  return {
    minimumHostApiVersion,
    input: {
      ...Object.fromEntries(
        rpcs.map(([name, declaration]) => [`rpc ${name}`, json(declaration.payload)]),
      ),
      ...commandOptions(hostApi["commands.dispatch"].payload, "input"),
      ...frames(ScopedClientMessageSchema, "client frame"),
    },
    output: {
      ...Object.fromEntries(
        rpcs.map(([name, declaration]) => [`rpc ${name}`, json(declaration.success)]),
      ),
      ...commandOptions(hostApi["commands.dispatch"].success, "output"),
      ...Object.fromEntries(
        Object.entries(frames(HostToClientMessageSchema, "host frame")).filter(
          ([name]) => !retiredHostFrames.has(name.slice("host frame ".length)),
        ),
      ),
      ...frames(ScopedHostMessageSchema, "host frame"),
      descriptor: json(HostDescriptorSchema),
    },
    frames: {},
  };
}

/**
 * The version an app states when it attaches is what the window admits, so its bounds move with
 * every release and are not a shape to hold still.
 */
function withoutStatedVersion(name: string, schema: JsonSchema): JsonSchema {
  if (name !== "client frame client.attach") return schema;
  const { apiVersion: _stated, ...properties } = schema.properties as Record<string, JsonSchema>;
  return { ...schema, properties };
}

/** Where the current tree breaks a reader or sender still inside the window. */
function windowBreaks(baseline: PersonalWire, current: PersonalWire): string[] {
  const breaks: string[] = [];
  for (const surface of ["input", "output"] as const) {
    for (const [name, schema] of Object.entries(baseline[surface])) {
      const next: JsonSchema | undefined = current[surface][name];
      if (!next) breaks.push(`${surface} ${name} was removed`);
      else
        breaks.push(
          ...surfaceBreaks(
            withoutStatedVersion(name, schema),
            withoutStatedVersion(name, next),
            surface,
            `${surface} ${name}`,
          ),
        );
    }
  }
  for (const name of Object.keys(current.input)) {
    if (
      (name.startsWith("rpc ") || name.startsWith("command ")) &&
      !(name in baseline.input) &&
      !Object.hasOwn(hostFeatureCapabilities, name)
    )
      breaks.push(`input ${name} needs a Home capability in hostFeatureCapabilities`);
  }
  for (const name of Object.keys(current.output))
    if (name.startsWith("host frame ") && !(name in baseline.output))
      if (!optInFrames.has(name.slice("host frame ".length)))
        breaks.push(`output ${name} was added, and apps inside the window cannot read it`);
  return [...new Set(breaks)];
}

function excludedByFloorMove(
  baseline: number,
  floor: number,
  releases: readonly Pick<ReleasedApi, "surface" | "current">[],
) {
  if (floor <= baseline) return [];
  return releases.filter(({ current }) => current < floor).map(({ surface }) => surface);
}

describe("personal wire compatibility", () => {
  it("keeps ordinary browser ticket and relay readiness bytes while fencing pooled tickets", () => {
    const fixture =
      '{"access":"read-write","audience":"opensteer-browser-runtime","creationOrigin":"person","wireVersion":2,"operationExpiresAt":"2026-08-09T18:00:18.000Z","remainingBudgetMs":18000,"expiresAt":"2026-08-09T18:01:00.000Z","identity":{"kind":"fresh"},"issuedAt":"2026-08-09T18:00:00.000Z","nonce":"nonce_0123456789abcdef","runtimeId":"runtime_local","sessionId":"bsn_00000000-0000-4000-8000-000000000002","subject":"usr_owner"}';
    const ordinary: unknown = JSON.parse(fixture);
    expect(JSON.stringify(BrowserAttachTicketClaimsSchema.parse(ordinary))).toBe(fixture);
    const attached = '{"type":"browser.attached"}';
    expect(JSON.stringify(BrowserBridgeAttachedSchema.parse(JSON.parse(attached)))).toBe(attached);
    const pooled = {
      ...BrowserAttachTicketClaimsSchema.parse(ordinary),
      pool: {
        slot: "slot",
        term: 1,
        instance: "00000000-0000-4000-8000-000000000003",
        epoch: 2,
        attachment: 3,
      },
    };
    expect(BrowserAttachTicketClaimsSchema.safeParse(pooled).success).toBe(false);
    expect(PooledBrowserAttachTicketClaimsSchema.safeParse(ordinary).success).toBe(false);
    expect(PooledBrowserAttachTicketClaimsSchema.parse(pooled)).toEqual(pooled);
    // The Home's end request (P15) is a pooled ticket only: no ordinary ticket carries it.
    const ending = { ...pooled, pool: { ...pooled.pool, end: true } };
    expect(PooledBrowserAttachTicketClaimsSchema.parse(ending)).toEqual(ending);
    expect(BrowserAttachTicketClaimsSchema.safeParse(ending).success).toBe(false);
    expect(
      PooledBrowserAttachTicketClaimsSchema.safeParse({
        ...pooled,
        pool: { ...pooled.pool, end: false },
      }).success,
    ).toBe(false);
  });

  it("adds the pooled browser's report and loss notice as optional fields both ways", () => {
    // A Home without a pooled browser sends the placement resource exactly as before.
    const ordinary = '{"kind":"browser-placement","placements":[]}';
    expect(JSON.stringify(PersonalResourceDataSchema.parse(JSON.parse(ordinary)))).toBe(ordinary);
    // A released client reads the placements and ignores the report it does not know.
    const pooled = {
      kind: "browser-placement",
      placements: [],
      pools: [
        {
          runnerId: "rnr_cloud",
          phase: "waking",
          since: "2026-11-21T00:00:00.000Z",
          start: { reason: "expired", at: "start-1" },
          failures: 0,
          pages: [{ surfaceId: "surface_a", outcome: "lost", typed: "yes" }],
          notReady: { reason: "unreachable" },
        },
      ],
    };
    const releasedPlacement = z.object({
      kind: z.literal("browser-placement"),
      placements: z.array(z.unknown()),
    });
    expect(releasedPlacement.parse(pooled)).toEqual({ kind: "browser-placement", placements: [] });
    expect(PersonalResourceDataSchema.parse(pooled)).toEqual(pooled);
    // A released client's activation, and a released Home's viewer, carry no notice fields.
    const activate = '{"idempotencyKey":"k","type":"tab.activate","tabId":"tab_1"}';
    expect(JSON.stringify(TabCommandSchema.parse(JSON.parse(activate)))).toBe(activate);
    const viewer =
      '{"kind":"page","sessionId":"bsn_00000000-0000-4000-8000-000000000002","surfaceId":"surface_a"}';
    expect(JSON.stringify(TabViewerSchema.parse(JSON.parse(viewer)))).toBe(viewer);
    // A pooled browser's notes travel only in the placement report: an activation names none.
    expect(
      TabCommandSchema.safeParse({ ...JSON.parse(activate), recoveryNoticeSeen: "note-1" }).success,
    ).toBe(false);
  });

  it("pairs every live app with both Homes and retires gaps as they close", () => {
    const original = [
      "desktop-beta -> desktop-stable",
      "desktop-stable -> desktop-beta",
      "ios-app-store -> desktop-beta",
      "ios-testflight -> desktop-stable",
    ];
    expect(existingApiGaps.filter((pair) => !original.includes(pair))).toEqual([]);
    expect(releasedApiGaps(releasedApis)).toEqual(existingApiGaps);
    // A regenerated baseline must not bypass the floor check. Only the original
    // 67-only releases predate this tree's 80 floor.
    for (const release of releasedApis) {
      expect(release.minimum).toBeLessThanOrEqual(hostApiVersion);
      if (
        minimumHostApiVersion === 80 &&
        release.current === 67 &&
        ((release.surface === "desktop-stable" && release.version === "0.1.808") ||
          (release.surface === "ios-app-store" && release.version === "0.1.803"))
      )
        continue;
      expect(release.current, release.surface).toBeGreaterThanOrEqual(minimumHostApiVersion);
    }
    expect(releasedApis.map((r) => r.surface).sort()).toEqual([
      "desktop-beta",
      "desktop-stable",
      "ios-app-store",
      "ios-testflight",
    ]);
  });

  it("checks every live release on a floor increase, including existing gaps", () => {
    const releases = [
      { surface: "ios-app-store", current: 67 },
      { surface: "desktop-stable", current: 80 },
      { surface: "desktop-beta", current: 81 },
    ] as const;
    expect(excludedByFloorMove(80, 80, releases)).toEqual([]);
    expect(excludedByFloorMove(80, 81, releases)).toEqual(["ios-app-store", "desktop-stable"]);
    expect(excludedByFloorMove(80, 81, releases.slice(2))).toEqual([]);
  });

  it("keeps serving every app inside the window", () => {
    expect(minimumHostApiVersion).toBeLessThanOrEqual(hostApiVersion);
    const current = personalWire();
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as PersonalWire;
    expect(
      excludedByFloorMove(baseline.minimumHostApiVersion, minimumHostApiVersion, releasedApis),
      "This floor would lock out live releases. Move it only past releases recorded as no longer live in released-api.ts.",
    ).toEqual([]);
    if (process.env[updateVariable] === "1") {
      expect(
        baseline.minimumHostApiVersion,
        "The baseline records the oldest version a Host serves; it moves only with minimumHostApiVersion.",
      ).toBeLessThan(minimumHostApiVersion);
      writeFileSync(baselinePath, `${JSON.stringify(current)}\n`);
      return;
    }
    expect(
      baseline.minimumHostApiVersion,
      `minimumHostApiVersion moved. Record the new baseline with ${updateVariable}=1 pnpm exec vitest run packages/protocol/src/personal-wire.test.ts`,
    ).toBe(minimumHostApiVersion);
    expect(
      windowBreaks(baseline, current),
      "This breaks apps the Home still serves. Make the change additive with an optional field or capability, or ship it expand-then-contract over two releases. The floor can only move past releases recorded as no longer live in released-api.ts.",
    ).toEqual([]);
  });

  it("catches a new frame type, a removed field and a new required input", () => {
    const baseline = personalWire();
    const strip = (wire: PersonalWire, surface: "input" | "output", name: string) => ({
      ...wire,
      [surface]: Object.fromEntries(Object.entries(wire[surface]).filter(([key]) => key !== name)),
    });
    const anyFrame = Object.keys(baseline.output).find((name) => name.startsWith("host frame "))!;
    expect(windowBreaks(strip(baseline, "output", anyFrame), baseline)).toEqual([
      `output ${anyFrame} was added, and apps inside the window cannot read it`,
    ]);
    const anyRpc = Object.keys(baseline.output).find((name) => name.startsWith("rpc "))!;
    expect(windowBreaks(baseline, strip(baseline, "output", anyRpc))).toEqual([
      `output ${anyRpc} was removed`,
    ]);
    expect(windowBreaks(strip(baseline, "input", "rpc personal.shell.get"), baseline)).toEqual([
      "input rpc personal.shell.get needs a Home capability in hostFeatureCapabilities",
    ]);
    expect(windowBreaks(strip(baseline, "input", "command tab.reopen"), baseline)).toEqual([]);
    expect(same(windowBreaks(baseline, baseline), [])).toBe(true);
  });

  it("compares a union nested in a union by its members, field by field", () => {
    const item = (fields: z.ZodRawShape) =>
      json(
        z.object({
          entries: z.array(
            z.union([
              z.discriminatedUnion("kind", [
                z.object({ kind: z.literal("request"), ...fields }),
                z.object({ kind: z.literal("run") }),
              ]),
              z.object({ kind: z.literal("gap") }),
            ]),
          ),
        }),
      );
    const before = item({ title: z.string() });
    expect(
      surfaceBreaks(before, item({ title: z.string(), note: z.string().optional() }), "output"),
    ).toEqual([]);
    expect(surfaceBreaks(before, item({}), "output").join("\n")).toContain(
      "oneOf[kind=request]/properties/title",
    );
  });

  it("carries unconfirmed-closing pooled sessions and browser.session.dismiss additively (X2)", () => {
    const session = {
      access: "read-write" as const,
      closeUnconfirmed: true as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "bsn_11111111-1111-4111-8111-111111111111",
      origin: "person" as const,
      placement: { kind: "runner" as const, runnerId: "rnr_11111111-1111-4111-8111-111111111111" },
      profileId: null,
      runtimeId: "rt-1",
      state: "closing" as const,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(HostedBrowserSessionSchema.parse(session).closeUnconfirmed).toBe(true);
    expect("closeUnconfirmed" in AgentBrowserSessionSummarySchema.shape).toBe(false);
    const report = BrowserPoolReportSchema.parse({
      runnerId: "rnr_11111111-1111-4111-8111-111111111111",
      phase: "running",
      since: "2026-01-01T00:00:00.000Z",
      unconfirmedClosings: [
        {
          sessionId: "bsn_11111111-1111-4111-8111-111111111111",
          surfaceIds: ["tab-1"],
        },
      ],
    });
    expect(report.unconfirmedClosings).toEqual([
      { sessionId: "bsn_11111111-1111-4111-8111-111111111111", surfaceIds: ["tab-1"] },
    ]);
    const command = hostApi["commands.dispatch"].payload.parse({
      idempotencyKey: "dismiss-x2-1",
      sessionId: "bsn_11111111-1111-4111-8111-111111111111",
      type: "browser.session.dismiss",
    });
    expect(command.type).toBe("browser.session.dismiss");
    expect(hostApi["commands.dispatch"].success.parse({ type: "browser.session.dismiss" })).toEqual(
      { type: "browser.session.dismiss" },
    );
  });
});
