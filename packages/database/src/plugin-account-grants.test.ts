import { AgentGrantSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import { intersectHeldGrants } from "./resource-access.js";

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
