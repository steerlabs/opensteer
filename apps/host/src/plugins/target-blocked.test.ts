import { expect, it } from "vitest";
import { BlockedSchema } from "@opensteer/core";
import { pluginTargetBlocked } from "./target-blocked.js";
import { localTargetBlocked } from "../devices/target-blocked.js";
import { createIntegrationId } from "@opensteer/integration-core";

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
it.each([{ dataApp: "Calendar", computerId: "dev_mac" }, { server: "Issues" }])(
  "keeps a local target's grant remedy separate from the task ceiling (%j)",
  (target) => {
    const readiness = {
      code: "ACCESS_GRANT_REQUIRED" as const,
      connectionId: null,
      serverId: createIntegrationId("server"),
      detail: null,
      requiredAccess: "read-write" as const,
    };
    const blocked = localTargetBlocked(readiness, "Local", target)!;
    expect(BlockedSchema.parse(blocked).code).toBe("access_required");
    // Only a data app is asked for; a server's access is the person's to allow in Plugins.
    expect(blocked.next).toBe(
      "dataApp" in target
        ? `Call access_request ${JSON.stringify({ ask: { kind: "data-app", ...target, access: "read-write" }, reason: "<why you need it>" })}.`
        : "Ask the person to allow read-write access to this server in Plugins in Opensteer.",
    );
    // An agent that cannot ask (a connected agent has no task to ask from) is never told to.
    const cannotAsk = localTargetBlocked(readiness, "Local", target, false);
    expect(cannotAsk).toMatchObject({
      code: "access_required",
      next: expect.stringMatching(/^Ask the person .*Opensteer/),
    });
    expect(cannotAsk?.next).not.toMatch(/task|owner|access_request/u);
    const readOnly = localTargetBlocked(
      { ...readiness, code: "READ_ONLY_TASK", requiredAccess: null },
      "Local",
      target,
    )!;
    expect(readOnly).toMatchObject({
      code: "read_only_task",
      next: expect.stringContaining("cannot raise this task's ceiling"),
    });
    expect(readOnly.next).not.toContain("access_request");
    expect(
      localTargetBlocked({ ...readiness, code: "READY", requiredAccess: null }, "Local", target),
    ).toBeUndefined();
    expect(
      localTargetBlocked(
        {
          ...readiness,
          code: "INTEGRATION_UNAVAILABLE",
          requiredAccess: null,
          detail: "Computer is offline.",
        },
        "Local",
        target,
      ),
    ).toEqual({
      code: "unavailable",
      message: "Local is unavailable: Computer is offline.",
      next: "Continue without it and tell the person what the message says.",
    });
  },
);
