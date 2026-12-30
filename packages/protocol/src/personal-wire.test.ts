import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  HostDescriptorSchema,
  assertSupportsOldestApi,
  hostApiVersions,
  minimumHostApiVersion,
  minimumServedApiVersion,
} from "@opensteer/deployment-authority";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HostToClientMessageSchema } from "./client.js";
import { PersonalResourceDataSchema } from "./resources.js";
import { TabCommandSchema, TabViewerSchema } from "./tabs.js";
import { ScopedClientMessageSchema, ScopedHostMessageSchema } from "./personal-sync.js";
import { assetUrlsResponse } from "./assets.js";
import { fileOpenResponse } from "./transcript-files.js";
import { hostApi, hostFeatureCapabilities } from "./host-api.js";
import { BrowserAttachTicketClaimsSchema, BrowserBridgeAttachedSchema } from "./browser.js";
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
  /** Absent from a baseline whose Home answered only what an app opens. */
  readonly minimumServedApiVersion?: number;
  readonly capabilities?: typeof hostFeatureCapabilities;
}

const baselinePath = new URL("./personal-wire.baseline.json", import.meta.url);
const updateVariable = "OPENSTEER_UPDATE_PERSONAL_WIRE";

/**
 * Realtime frame types a Host sends only to subscribers that asked for them,
 * so a reader from before them never receives one. Every other new frame type
 * would reach an app that cannot read it.
 */
// Sent only after a client.workspace binding on an attached workspace-v1 socket.
// The two of `client.send`, and `host.parts`, go only to an app that asked for them in its socket's URL.
const optInFrames = new Set<string>([
  "host.workspace",
  "host.sends",
  "host.send.result",
  "host.parts",
]);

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

/**
 * A `host.workspace` leaves out who asks only when that is a connected agent, whose requests go to
 * registered screens alone (`screens-v1`), never to an app that knows only its calls.
 */
const askedByConnection = new Set([
  "output host frame host.workspace/properties/threadId became optional",
  "output host frame host.workspace/properties/runId became optional",
]);

interface ChangeRows {
  readonly properties: {
    readonly changes: { readonly items: { readonly anyOf: readonly ChangeRow[] } };
  };
}
interface ChangeRow {
  readonly properties: {
    readonly entityKind: { readonly const?: string; readonly enum?: readonly string[] };
  };
}
const changeRows = (wire: PersonalWire) =>
  (wire.output["host frame host.changes"] as unknown as ChangeRows).properties.changes.items.anyOf;
const rowKinds = (wire: PersonalWire) =>
  new Set(changeRows(wire).flatMap(({ properties }) => properties.entityKind.const ?? []));

/** The wire as a reader that knows only these kinds of `host.changes` row is left with it. */
function readingRows(wire: PersonalWire, kinds: ReadonlySet<string>): PersonalWire {
  const copy = JSON.parse(JSON.stringify(wire)) as PersonalWire;
  const { items } = (copy.output["host frame host.changes"] as unknown as ChangeRows).properties
    .changes;
  Object.assign(items, {
    anyOf: items.anyOf.flatMap((row) => {
      const { entityKind } = row.properties;
      if (entityKind.enum)
        Object.assign(entityKind, { enum: entityKind.enum.filter((kind) => kinds.has(kind)) });
      return entityKind.const === undefined || kinds.has(entityKind.const) ? [row] : [];
    }),
  });
  return copy;
}

function notificationKinds(wire: PersonalWire) {
  const frame = wire.output["host frame host.notification"] as {
    properties: { notification: { properties: { kind: { enum: string[] } } } };
  };
  return frame.properties.notification.properties.kind;
}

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
    minimumServedApiVersion,
    capabilities: hostFeatureCapabilities,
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
      // Test the production response contracts selected by pre-media requests.
      "rpc asset.urls": json(
        assetUrlsResponse({
          assets: [{ source: { kind: "path", path: "image.png" }, variant: "preview" }],
        }),
      ),
      "rpc file.open": json(
        fileOpenResponse({ threadId: null, source: { kind: "path", path: "report.md" } }),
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

/** Where the current tree breaks a reader or sender still inside the window. */
function windowBreaks(baseline: PersonalWire, current: PersonalWire): string[] {
  const breaks: string[] = [];
  // A new kind of `host.changes` row is no break: every app since API 80 leaves out a row of a
  // kind it does not know and keeps its session (`readScopedHostMessage`).
  const read = readingRows(current, rowKinds(baseline));
  // The apps parse host.notification separately with safeParse and ignore an unfamiliar kind.
  // Keep checking every kind the older app knows, and all the fields of the frame.
  const known = notificationKinds(baseline).enum;
  const kinds = notificationKinds(read);
  kinds.enum = kinds.enum.filter((kind) => known.includes(kind));
  for (const surface of ["input", "output"] as const) {
    for (const [name, schema] of Object.entries(baseline[surface])) {
      const next: JsonSchema | undefined = read[surface][name];
      if (!next) breaks.push(`${surface} ${name} was removed`);
      else breaks.push(...surfaceBreaks(schema, next, surface, `${surface} ${name}`));
    }
  }
  // Once a command enters the baseline it still needs its original feature
  // check. An older Home may implement the same API without that command.
  for (const [name, capability] of Object.entries(baseline.capabilities ?? {}))
    if (Reflect.get(current.capabilities ?? {}, name) !== capability)
      breaks.push(`input ${name} lost its Home capability ${capability}`);
  for (const name of Object.keys(current.input)) {
    if (
      (name.startsWith("rpc ") || name.startsWith("command ")) &&
      !(name in baseline.input) &&
      !Object.hasOwn(current.capabilities ?? {}, name)
    )
      breaks.push(`input ${name} needs a Home capability in hostFeatureCapabilities`);
  }
  for (const name of Object.keys(current.output))
    if (name.startsWith("host frame ") && !(name in baseline.output))
      if (!optInFrames.has(name.slice("host frame ".length)))
        breaks.push(`output ${name} was added, and apps inside the window cannot read it`);
  // `plugins.server.place` is gone by decision: `plugins.server.install` adds a plugin to a
  // computer or moves it. No released phone app sends it, and the desktop's interface comes from
  // its own Home. Every other field and command is still checked across that cut.
  return [...new Set(breaks)].filter(
    (issue) =>
      !/^(input|output) command plugins\.server\.place was removed$/u.test(issue) &&
      !askedByConnection.has(issue),
  );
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
    const ending = { ...pooled, pool: { ...pooled.pool, end: true } };
    expect(BrowserAttachTicketClaimsSchema.safeParse(ending).success).toBe(false);
  });

  it("keeps ordinary placement, activation and viewer bytes unchanged", () => {
    const ordinary = '{"kind":"browser-placement","placements":[]}';
    expect(JSON.stringify(PersonalResourceDataSchema.parse(JSON.parse(ordinary)))).toBe(ordinary);
    const activate = '{"idempotencyKey":"k","type":"tab.activate","tabId":"tab_1"}';
    expect(JSON.stringify(TabCommandSchema.parse(JSON.parse(activate)))).toBe(activate);
    const viewer =
      '{"kind":"page","sessionId":"bsn_00000000-0000-4000-8000-000000000002","surfaceId":"surface_a"}';
    expect(JSON.stringify(TabViewerSchema.parse(JSON.parse(viewer)))).toBe(viewer);
    expect(
      TabCommandSchema.safeParse({ ...JSON.parse(activate), recoveryNoticeSeen: "note-1" }).success,
    ).toBe(false);
  });

  it("keeps serving every app inside the window", () => {
    assertSupportsOldestApi("This build", hostApiVersions);
    const current = personalWire();
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as PersonalWire;
    // The PR can change both the implementation and the snapshot. Check the
    // previous contract independently in the full checkout used by ci-lint.
    const previous: PersonalWire =
      process.env.CI_EVENT === "pull_request"
        ? JSON.parse(
            execFileSync(
              "git",
              ["show", "HEAD^1:packages/protocol/src/personal-wire.baseline.json"],
              {
                encoding: "utf8",
                maxBuffer: 16 * 1024 * 1024,
              },
            ),
          )
        : baseline;
    expect(minimumHostApiVersion).toBeGreaterThanOrEqual(previous.minimumHostApiVersion);
    // Only a Home that stops answering an app may drop what that app sends or reads.
    if (
      minimumServedApiVersion <=
      (previous.minimumServedApiVersion ?? previous.minimumHostApiVersion)
    ) {
      // Beta 0.2.121 sends none of these commands to an API 81 Home. Compare
      // the exact removals on that transition. A refreshed baseline expects none.
      const retired: string[] = [];
      if (previous.minimumHostApiVersion === 81) {
        for (const name of [
          "viewer.timeZone.update",
          "ui.update",
          "backup.run",
          "browser.pool.restart",
          "browser.pool.notice.seen",
          "browser.session.dismiss",
        ]) {
          if (previous.input[`command ${name}`])
            retired.push(`input command ${name} was removed`, `output command ${name} was removed`);
        }
        if (previous.input["command browser.pool.restart"])
          retired.push(
            "output rpc resources.detail.get/properties/data/oneOf[kind=browser-placement]/properties/pools was removed",
            "output command browser.session.start/properties/session/properties/closeUnconfirmed was removed",
          );
      }
      // Which memory pass an automation was: every app since API 81 reads it as optional and asks
      // for none by it (Stable 0.2.20, Beta 0.2.121, Insider 0.2.179), and no Home has passes now.
      if ("systemRole" in (previous.input["rpc triggers.list"]!.properties as object))
        retired.push(
          "input rpc triggers.list/properties/systemRole was removed",
          "output rpc triggers.get/properties/trigger/properties/systemRole was removed",
          "output rpc triggers.list/properties/triggers/items/properties/systemRole was removed",
          ...["create", "reschedule", "status.set", "update"].map(
            (change) =>
              `output command trigger.${change}/properties/trigger/properties/systemRole was removed`,
          ),
        );
      // The App Store app 0.2.20 opens a task with it. No app of this tree sends it, so nothing asks
      // for a capability.
      if (!previous.input["command thread.create"])
        retired.push(
          "input command thread.create needs a Home capability in hostFeatureCapabilities",
        );
      expect(
        windowBreaks(previous, current).sort(),
        "A supported app or Home would break. Preserve the old shape and gate new features on capabilities.",
      ).toEqual(retired.sort());
    }
    if (process.env[updateVariable] === "1") {
      // One property a line, so that git joins the changes of two branches by itself.
      writeFileSync(baselinePath, `${JSON.stringify(current, null, 1)}\n`);
      return;
    }
    expect(
      same(baseline, current),
      `Record compatible wire changes with ${updateVariable}=1 pnpm exec vitest run packages/protocol/src/personal-wire.test.ts`,
    ).toBe(true);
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

  it("lets an app skip a new notification kind and keeps all its old ones", () => {
    const current = personalWire();
    const earlier = personalWire();
    const kinds = notificationKinds(earlier);
    kinds.enum = kinds.enum.filter((kind) => kind !== "agent-access");
    expect(windowBreaks(earlier, current)).toEqual([]);
    expect(windowBreaks(current, earlier).join("\n")).toContain("kind/enum changed");
  });

  it("lets the shell gain a kind of row that apps leave out, and never lose one", () => {
    const wire = personalWire();
    const kinds = rowKinds(wire);
    kinds.delete("main-computer");
    const without = readingRows(wire, kinds);
    expect(windowBreaks(without, wire)).toEqual([]);
    const lost = windowBreaks(wire, without).join("\n");
    expect(lost).toContain("[operation=upsert,entityKind=main-computer] was removed");
    expect(lost).toContain("[operation=remove]/properties/entityKind/enum changed");
  });

  it("rejects a narrower client.attach even if the Home still advertises the same versions", () => {
    const wire = personalWire();
    const name = "client frame client.attach";
    const attach = wire.input[name]!;
    const properties = {
      ...(attach.properties as Record<string, JsonSchema>),
      apiVersion: json(z.literal(81)),
    };
    const input = { ...wire.input, [name]: { ...attach, properties } };
    expect(windowBreaks(wire, { ...wire, input }).join("\n")).toContain(
      "input client frame client.attach/properties/apiVersion",
    );
  });

  it("preserves a shipped command and its feature check after refreshing the baseline", () => {
    const wire = personalWire();
    const name = "command thread.place";
    const { [name]: _capability, ...rest } = wire.capabilities!;
    expect(windowBreaks(wire, { ...wire, capabilities: rest })).toContain(
      "input command thread.place lost its Home capability task-arrangement-v1",
    );
    const command = wire.input[name]!;
    const properties = {
      ...(command.properties as Record<string, JsonSchema>),
      pinned: { type: "string" },
    };
    const input = { ...wire.input, [name]: { ...command, properties } };
    expect(windowBreaks(wire, { ...wire, input })).toContain(
      "input command thread.place/properties/pinned/type changed",
    );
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
});
