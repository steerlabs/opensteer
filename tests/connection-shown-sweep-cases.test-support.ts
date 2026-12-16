import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";

import {
  createMachineAccessDatabase,
  resetMachineAccessDatabase,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";

import {
  calendarTools,
  createConnectionShownHarness,
  inputOf,
  namespaceOf,
  notAnId,
  pathForms,
  retired,
  sweep,
  type Args,
  type ConnectionShownWorld as World,
  type Naming,
  type Value,
} from "./connection-shown-sweep.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;

/**
 * What a connection is shown, swept across every tool it is listed.
 *
 * A grant that names an approval the one rule no longer lends (`grantedDeviceApprovals`: the
 * device removed, the approval blocked, revoked and made again as a new row, the app's signer
 * changed, or an app on a device the grant does not name) shows a connection exactly what a grant
 * without it shows: every reply, byte for byte, ids aside. And what the rule does lend but cannot
 * reach now (the Apps switch off, the device offline, a macOS permission missing, the helper not
 * running) is listed with the reason its call gives, for a connected agent and for a Run of the
 * person's own agents alike, and asks the person nothing.
 */
/** The sweep over the named invalidations. Each file sweeps a few, so no shard waits long on one. */
export function connectionShownSweep(cases: readonly string[]) {
  integration("what a connection is shown", () => {
    beforeAll(async () => {
      database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
    }, 120_000);
    afterAll(async () => database?.drop(), 120_000);
    beforeEach(async () => resetMachineAccessDatabase(database!.url));
    const closers: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const close of closers.splice(0)) await close().catch(() => undefined);
    }, 60_000);
    const keep = <T extends { close(): Promise<void> }>(value: T): T => {
      closers.unshift(() => value.close());
      return value;
    };
    const { world, grantOf, namedValues, normalised, parting, reply, resolve } =
      createConnectionShownHarness(() => database!.url, keep);

    const invalidations: readonly [
      string,
      (world: World) => Promise<{ readonly naming: Naming; readonly known: readonly string[] }>,
    ][] = [
      [
        "the device is removed",
        async (w) => {
          await w.host.store.database
            .updateTable("devices")
            .set({ removedAt: new Date() })
            .where("id", "=", w.mac as never)
            .execute();
          return {
            naming: { calendar: w.calendar, notes: { id: w.notes, device: w.mac } },
            known: [],
          };
        },
      ],
      [
        "the device belongs to someone else",
        async (w) => {
          const other = `usr_${randomUUID()}`;
          await w.host.store.database
            .insertInto("users")
            .values({
              id: other,
              displayName: "Other",
              email: `other-${other}@invalid.test`,
              emailVerified: true,
            } as never)
            .execute();
          await w.host.store.database
            .updateTable("devices")
            .set({ ownerUserId: other } as never)
            .where("id", "=", w.mac as never)
            .execute();
          return {
            naming: { calendar: w.calendar, notes: { id: w.notes, device: w.mac } },
            known: [],
          };
        },
      ],
      [
        "the approval was revoked and made again as a new row",
        async (w) => {
          await w.host.store.database
            .updateTable("integrationConnections")
            .set({ status: "revoked" })
            .where("id", "in", [w.calendar, w.notes] as never)
            .execute();
          const calendar = await w.approveCalendar("calendar-again");
          const notes = await w.seedNotes();
          // The new rows are the person's and lent to Everything; the grant names the old ones.
          expect([calendar, notes]).not.toContain(w.calendar);
          return {
            naming: { calendar: w.calendar, notes: { id: w.notes, device: w.mac } },
            known: [
              calendar,
              notes,
              namespaceOf(calendar),
              ...calendarTools.flatMap((tool) => pathForms(namespaceOf(calendar), tool)),
            ],
          };
        },
      ],
      [
        "the app's signer changed",
        async (w) => {
          await w.host.store.database
            .updateTable("integrationConnections")
            .set({
              computerApp: sql`jsonb_set(computer_app, '{teamId}', '"NEWSIGNER1"')`,
            } as never)
            .where("id", "=", w.notes as never)
            .execute();
          return { naming: { notes: { id: w.notes, device: w.mac } }, known: [] };
        },
      ],
      [
        "the grant names the app on another device",
        async (w) => ({ naming: { notes: { id: w.notes, device: w.callerDevice } }, known: [] }),
      ],
    ];

    const unknown = cases.filter((name) => !invalidations.some(([known]) => known === name));
    if (unknown.length) throw new Error(`No such sweep case: ${unknown.join(", ")}`);
    it.each(invalidations.filter(([name]) => cases.includes(name)))(
      "shows a grant naming an approval the rule does not lend (%s) exactly what a grant without it shows",
      async (_, invalidate) => {
        const w = await world();
        const everything = keep(await connectAgent(w.host, { scope: "everything" }));
        // Every id the fixtures know, as an Everything connection is shown them before the change.
        const harvested = new Set<string>([
          w.calendar,
          w.notes,
          w.mac,
          w.callerDevice,
          w.profileId,
        ]);
        const root = (await everything.call("discover", {})).structuredContent as {
          items: { id: string }[];
        };
        for (const { id } of root.items) {
          harvested.add(id);
          const detail = (await everything.call("discover", { id })).structuredContent as {
            items?: { id: string }[];
          };
          for (const item of detail.items ?? []) harvested.add(item.id);
        }
        const { naming, known } = await invalidate(w);
        for (const id of known) harvested.add(id);
        // Grant A names the approval; B names only the browser profile; C names, in A's shape, an
        // approval and a device that never existed.
        const invented: Naming = {
          ...(naming.calendar ? { calendar: `con_${randomUUID()}` } : {}),
          ...(naming.notes
            ? {
                notes: {
                  id: `con_${randomUUID()}`,
                  device: `rnr_${randomUUID()}`,
                  ...(naming.notes.teamId ? { teamId: naming.notes.teamId } : {}),
                },
              }
            : {}),
        };
        const grants = {
          a: { naming, values: namedValues(naming) },
          b: { naming: {}, values: namedValues(naming) },
          c: { naming: invented, values: namedValues(invented) },
        };
        const agents = {
          a: keep(await connectAgent(w.host, grantOf(w.profileId, grants.a.naming))),
          b: keep(await connectAgent(w.host, grantOf(w.profileId, grants.b.naming))),
          c: keep(await connectAgent(w.host, grantOf(w.profileId, grants.c.naming))),
        };
        const listed = {
          a: new Set((await agents.a.tools()).map(({ name }) => name)),
          b: new Set((await agents.b.tools()).map(({ name }) => name)),
          c: new Set((await agents.c.tools()).map(({ name }) => name)),
        };
        // The tool list follows what the grant names, not what is lent: A's is C's.
        expect([...listed.a].sort()).toEqual([...listed.c].sort());
        const stateOfB = (await agents.b.tools()).find(({ name }) => name === "opensteer_state");
        const areasOfB = new Set(
          (stateOfB?.inputSchema as { properties?: { area?: { enum?: string[] } } } | undefined)
            ?.properties?.area?.enum ?? [],
        );
        const schemas = new Map(
          [...(await agents.a.tools()), ...(await everything.tools())].map((tool) => [
            tool.name,
            tool,
          ]),
        );
        // A connection-facing tool the sweep does not know fails here.
        expect([...schemas.keys()].filter((name) => !(name in sweep))).toEqual([]);

        // What each id-carrying call names: the fixtures' ids, and what each grant names, as that
        // grant's own (an id built from one A names is named that way, so each grant echoes its own).
        const own = Object.values(grants.a.values);
        const fixtures = [...harvested].filter((id) => !own.some((value) => id.includes(value!)));
        const ids: Value[] = [
          ...fixtures,
          { named: "calendar" },
          { named: "notes" },
          { named: "device" },
          { named: "app" },
          { named: "namespace", form: (namespace) => `tools[${JSON.stringify(namespace)}]` },
        ];
        const paths: Value[] = [
          ...ids.filter((id) => typeof id !== "string" || id.startsWith("tools")),
          ...calendarTools.flatMap((tool) =>
            [0, 1, 2].map((form) => ({
              named: "namespace" as const,
              form: (namespace: string) => pathForms(namespace, tool)[form]!,
            })),
          ),
        ];
        const calls: [string, Args][] = [];
        for (const name of [...listed.a, ...retired]) {
          const plain = sweep[name]?.(
            name.startsWith("plugin_") || name === "discover" ? paths.concat(ids) : ids,
          ) ?? [{}];
          for (const args of plain) calls.push([name, args]);
          const properties = Object.keys(
            (schemas.get(name)?.inputSchema as { properties?: Record<string, unknown> } | undefined)
              ?.properties ?? {},
          ).filter((property) => !notAnId.has(property));
          for (const property of properties)
            for (const id of ids) calls.push([name, { ...plain[0], [property]: id }]);
        }
        // A plugin call with each tool's own input, reads and a write.
        for (const tool of calendarTools)
          for (const form of [0, 1, 2])
            calls.push([
              "plugin_call",
              {
                calls: {
                  path: {
                    named: "namespace",
                    form: (namespace: string) => pathForms(namespace, tool)[form]!,
                  },
                  input: inputOf(tool),
                },
              },
            ]);

        // Connecting the browser profile itself starts its browser, which this Home has none of: it
        // names no approval and is the same profile in every grant, so it is not swept.
        const startsTheProfile = ([name, args]: [string, Args]) =>
          name === "browser_connect" &&
          (args.profileId === w.profileId || (args.profileId === undefined && !args.tabId));
        // Deduplicate calls that resolve to identical MCP arguments across all three grants
        // (paths/ids overlaps and non-string plugin_execute entries would otherwise re-run the same call).
        const seenCallKeys = new Set<string>();
        const swept = calls.filter((call) => {
          if (startsTheProfile(call)) return false;
          const [name, args] = call;
          const key = JSON.stringify([
            name,
            resolve(args, grants.a.values),
            resolve(args, grants.b.values),
            resolve(args, grants.c.values),
          ]);
          if (seenCallKeys.has(key)) return false;
          seenCallKeys.add(key);
          return true;
        });
        const seen = { a: 0, b: 0, c: 0 };
        // A connection's browser code runs in one context for each profile, which takes one call at
        // a time and refuses a second. Two of one connection's calls at once would race for it, and
        // which of them is refused would differ between grants, so each connection sends its
        // browser code one call after another.
        const browserCode: Record<"a" | "b" | "c", Promise<unknown>> = {
          a: Promise.resolve(),
          b: Promise.resolve(),
          c: Promise.resolve(),
        };
        for (let start = 0; start < swept.length; start += 16)
          await Promise.all(
            swept.slice(start, start + 16).map(async ([name, args]) => {
              const replyOf = async (key: "a" | "b" | "c") => {
                const values = grants[key].values;
                const turn = name === "browser_use" ? browserCode[key] : Promise.resolve();
                const sent = turn.then(() =>
                  reply(agents[key], name, resolve(args, values) as Args),
                );
                if (name === "browser_use") browserCode[key] = sent;
                return normalised(await sent, values, agents[key].id);
              };
              const [a, b, c] = await Promise.all([replyOf("a"), replyOf("b"), replyOf("c")]);
              const label = `${name} ${JSON.stringify(resolve(args, grants.a.values))}`;
              // Against a grant naming an approval that never existed: always the same.
              expect(a === c, `${label} (C)${parting(a, c)}`).toBe(true);
              seen.c++;
              // Against the browser profile alone: the same wherever both are listed the tool, and
              // the reply is not the connection's own grant (what the person consented to, as the
              // tool list is: that it names an approval is the grant, not what is lent).
              const ownGrant = name === "opensteer_state" && args.area === "connections";
              // The devices area, like computer_use, is there for a grant that names a device app.
              const shape = name === "opensteer_state" && !areasOfB.has(String(args.area));
              if (listed.a.has(name) === listed.b.has(name) && !ownGrant && !shape) {
                expect(a === b, `${label} (B)${parting(a, b)}`).toBe(true);
                seen.b++;
              }
              seen.a++;
            }),
          );
        expect(seen.b).toBeGreaterThan(0);
        // Nothing reached the device, and no one was asked.
        expect(w.helper.invocations).toEqual([]);
        expect(await w.waitingRequests()).toEqual([]);
      },
      // Hundreds of calls by three connections: as many as the tools and ids a connection is shown.
      120_000,
    );
  });
}
