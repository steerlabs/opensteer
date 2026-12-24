import { AgentGrantSchema, DeviceIdSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import {
  coveredPluginServers,
  executionGrantAccess,
  grantAsHeld,
  grantedInstallation,
  intersectHeldGrants,
} from "./resource-access.js";

it("delegated plugin access intersects accounts, levels and the parent's whole-plugin limit", () => {
  const grant = (accounts?: string[], access = "read-write") =>
    AgentGrantSchema.parse({
      scope: "selected",
      tasks: true,
      resources: [
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: "calendar" },
          access,
          accounts: accounts?.map((id) => ({
            accountId: "acc_" + id.replace("+", ""),
            access: id.startsWith("+") ? "read-write" : "read",
          })),
        },
      ],
    });
  const parent = grant(["work", "+personal"]);
  expect(intersectHeldGrants(grant(), parent)).toEqual(parent);
  expect(intersectHeldGrants(parent, grant())).toEqual(parent);
  expect(intersectHeldGrants(parent, grant(undefined, "read"))).toEqual(
    grant(["work", "personal"]),
  );
  expect(intersectHeldGrants(parent, grant(["+work", "+other"]))).toEqual(grant(["work"]));
  expect(intersectHeldGrants(parent, grant(["+other"]))).toMatchObject({ resources: [] });
});

it("never leaves the server part of a plugin the grant gives nothing of", () => {
  const deviceId = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-000000000001");
  const held = (terms: object, ...others: object[]) =>
    grantAsHeld(
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: "calendar" },
            access: "read-write",
            ...terms,
          },
          ...others,
        ],
      }),
      {
        devices: [deviceId],
        homes: [],
        resources: [],
        serverParts: [{ pluginId: "calendar", transportId: "calendar", deviceId }],
      },
    );
  const tool = { name: "list", readOnly: true };
  const server = { kind: "plugin-server", pluginId: "calendar" } as const;
  const account = (id: string) => ({ accounts: [{ accountId: id, access: "read-write" }] });
  const reaches = (grant: ReturnType<typeof held>) => [
    grantedInstallation(grant, "calendar"),
    grantedInstallation(grant, "calendar", tool),
    executionGrantAccess(grant, server),
  ];
  const all = { kind: "all" };
  const nothing = [null, null, null];

  const same = intersectHeldGrants(held(account("acc_a")), held(account("acc_a")));
  expect(reaches(same)).toEqual([all, all, "read-write"]);
  // Different accounts leave nothing of the plugin, its server's tools included.
  const apart = intersectHeldGrants(held(account("acc_a")), held(account("acc_b")));
  expect(apart).toMatchObject({ resources: [] });
  expect(reaches(apart)).toEqual(nothing);
  // The same where the whole computer covers it: the exception that is left gives no tool.
  const device = { kind: "device", deviceId };
  const covered = intersectHeldGrants(
    held(account("acc_a"), device),
    held(account("acc_b"), device),
  );
  expect(reaches(covered)).toEqual(nothing);

  // No tool chosen is nothing given, whether or not a tool is named.
  expect(reaches(held({ tools: [] }))).toEqual(nothing);
  expect(
    coveredPluginServers(intersectHeldGrants(held({ tools: ["list"] }), held({ tools: ["save"] }))),
  ).toEqual([]);
  expect(reaches(intersectHeldGrants(held({}), held({ tools: ["list"] })))).toEqual([
    all,
    all,
    "read-write",
  ]);
});
