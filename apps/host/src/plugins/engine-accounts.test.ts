import { expect, test } from "vitest";
import { Effect, Option } from "effect";
import {
  StorageHost,
  type App,
  type AppId,
  type BlobStorage,
  type OwnerId,
  type PluginEngine,
} from "@opensteer/plugin-engine-sdk/core";
import type { SqlClient } from "effect/sql";
import { engineAccounts, freeAppName } from "./engine-accounts.js";

test("a new app whose address is taken is made under the next free one", () => {
  const taken = new Set(["notes", "notes-2", "search-tools"]);
  // A free address keeps the name exactly as it was asked for.
  expect(freeAppName("Ledger", taken)).toBe("Ledger");
  // The same name, and a different name with the same address, both move to the next free one.
  expect(freeAppName("Notes", taken)).toBe("Notes 3");
  expect(freeAppName("notes!", taken)).toBe("notes! 3");
  expect(freeAppName("Notes", new Set(["notes"]))).toBe("Notes 2");
  // A name too long for its address to hold the number is named by the address itself.
  const long = "a".repeat(80);
  const numbered = freeAppName(long, new Set(["a".repeat(63)]));
  expect(numbered).toBe(`${"a".repeat(61)}-2`);
  expect(numbered).toHaveLength(63);
});

test.each(["raw", "plain", "number", "boolean"] as const)(
  "consent pins runtime %s exposure for every method of a requirement",
  async (exposure) => {
    const token = { type: "string" };
    const app = {
      id: "app_test",
      activeVersion: "dpl_test",
      requirements: {
        accounts: {
          service: {
            scope: "user",
            provider: "prv_test",
            cardinality: "one",
            definition: {
              name: "Service",
              hosts: ["api.example.com"],
              auth: {
                key: {
                  type: "secrets",
                  label: "Key",
                  fields: { type: "object", properties: { token } },
                },
              },
            },
          },
        },
      },
    } as unknown as App;
    const adapter = engineAccounts({
      sql: {} as SqlClient.SqlClient,
      engine: Effect.succeed({
        apps: { get: () => Effect.succeed(app), version: () => Effect.succeed({ build: "build" }) },
      } as unknown as PluginEngine),
      owner: "owner" as OwnerId,
      blobs: {
        get: () => Effect.succeed(Option.some(new TextEncoder().encode('{"protocol":14}'))),
      } as unknown as BlobStorage,
      company: () => false,
      authorizeBackground: () => Effect.void,
      scheduleAccess: () => Effect.succeed(undefined),
    });
    const target = { plugin: app.id, requirement: "service", scope: "user" as const };
    const sealed = await Effect.runPromise(adapter.review(target));
    expect(sealed.credential).toBe("sealed");
    if (exposure === "raw" || exposure === "plain")
      Object.assign(app.requirements.accounts.service!.definition.auth.key!, {
        [exposure]: ["token"],
      });
    else token.type = exposure;
    const exposed = await Effect.runPromise(adapter.review(target));
    expect(exposed.credential).toBe("value");
    expect(exposed.digest).not.toBe(sealed.digest);
  },
);

test("looks for the accounts a company provides only with a company", async () => {
  const app = {
    id: "app_test",
    activeVersion: "dpl_test",
    requirements: {
      accounts: {
        service: {
          scope: "user",
          provider: "prv_test",
          cardinality: "many",
          definition: { name: "Service", hosts: ["api.example.com"], auth: {} },
        },
      },
    },
  } as unknown as App;
  const asked: string[] = [];
  // Every statement of the adapter's own, none of which finds anything.
  const sql = Object.assign(
    (text: TemplateStringsArray) =>
      Effect.sync(() => {
        asked.push(text.join("?").trim().split(/\s+/u).slice(0, 4).join(" "));
        return [];
      }),
    { literal: (text: string) => text },
  ) as unknown as SqlClient.SqlClient;
  const same = (_table: unknown, work: unknown) => work;
  let company = false;
  const adapter = engineAccounts({
    sql,
    engine: Effect.succeed({
      apps: { get: () => Effect.succeed(app), version: () => Effect.succeed({ build: "build" }) },
      accounts: { get: () => Effect.succeed({ provider: "prv_test" }) },
      webhooks: { unlink: () => Effect.void },
      [StorageHost]: { read: same, write: same, transaction: (work: unknown) => work },
    } as unknown as PluginEngine),
    owner: "owner" as OwnerId,
    blobs: {
      get: () => Effect.succeed(Option.some(new TextEncoder().encode('{"protocol":14}'))),
    } as unknown as BlobStorage,
    company: () => company,
    authorizeBackground: () => Effect.void,
    scheduleAccess: () => Effect.succeed(undefined),
  });
  const target = { plugin: app.id, requirement: "service", scope: "user" as const };
  const consent = await Effect.runPromise(adapter.review(target));
  const linked = { ...target, account: "acc_test" };
  const statements = async (work: Effect.Effect<unknown, unknown>) => {
    await Effect.runPromise(work);
    return asked.splice(0);
  };
  const lock = "select id from plugin_engine_apps";
  const links = "select requirement, scope, account,";
  // As it is without companies at all: only a slot for one account is read before it changes.
  const acts: [Effect.Effect<unknown, unknown>, string[]][] = [
    [adapter.provided(), []],
    [adapter.notProvided("acc_test"), []],
    [
      adapter.link({ ...linked, consent }),
      [lock, "insert into opensteer_account_links (app,", links],
    ],
    [adapter.unlink(linked), [lock, "delete from opensteer_account_links where", links]],
    [
      adapter.hooks.appRemoving!(app.id as AppId) as Effect.Effect<unknown, unknown>,
      ["select owner_id from public.personal_settings"],
    ],
  ];
  for (const [work, expected] of acts) expect(await statements(work)).toEqual(expected);
  company = true;
  for (const [work] of acts) expect(await statements(work)).toContain("select account, app from");
});
