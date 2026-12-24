import { expect, it } from "vitest";
import { BlockedSchema } from "@opensteer/core";
import { pluginTargetBlocked } from "./target-blocked.js";

it("names the missing plugin account without suggesting credentials or another identity", () => {
  const input = {
    id: "plugin-mail",
    name: "Mail",
    reason: "Account required",
    requirements: { mail: { scope: "user" as const } },
    readiness: { mail: { state: "required-but-missing" as const, consent: null } },
  };
  expect(pluginTargetBlocked({ ...input, canRequestAccount: false }).next).toContain(
    "does not allow requesting a link",
  );
  expect(
    pluginTargetBlocked({
      ...input,
      readiness: { mail: { state: "consent-needs-review", consent: null } },
    }),
  ).toMatchObject({
    code: "sign_in_required",
    message: "Mail needs its account link reviewed.",
    next: expect.stringContaining('access_request {"ask":{"kind":"plugin-account"'),
  });
  expect(pluginTargetBlocked({ ...input, connection: true }).next).toBe(
    'Call opensteer_command {"command":{"type":"plugins.account.link","pluginId":"plugin-mail","requirement":"mail","scope":"user"},"reason":"<why you need it>"}.',
  );
  expect(
    pluginTargetBlocked({ ...input, connection: true, canRequestAccount: false }).next,
  ).not.toContain("opensteer_command");
  const blocked = pluginTargetBlocked(input);
  expect(BlockedSchema.parse(blocked)).toEqual({
    code: "sign_in_required",
    message: "Mail needs a connected account.",
    next: 'Call access_request {"ask":{"kind":"plugin-account","pluginId":"plugin-mail","requirement":"mail","scope":"user"},"reason":"<why you need it>"}.',
  });
  expect(
    pluginTargetBlocked({ ...input, readiness: { mail: { state: "usable", consent: null } } }),
  ).toMatchObject({
    code: "unavailable",
    message: "Account required",
    next: expect.stringContaining("Plugins"),
  });
});
