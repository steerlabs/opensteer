import { createId, type AgentGrant } from "@opensteer/core";
import { expect, it } from "vitest";
import { connectionInstructionsFor } from "./guides.js";
import { toolsFor } from "./tools-for.js";

const empty = { scope: "selected", tasks: false, resources: [] } as const;
const nothingShared =
  "Nothing was shared with you when this session began. The person decides what to share, in Opensteer under Settings → Agents. After that, reconnect to see the new tools.";

it("explains an empty grant at the start of a session and offers only the state tool", () => {
  const offered = toolsFor({ kind: "connection", grant: empty, accessMode: "approval-required" });
  expect(offered.map(({ name }) => name)).toEqual(["opensteer_state"]);
  expect(connectionInstructionsFor(empty, offered).split("\n")).toEqual([
    "Opensteer gives you what the person shared from their own devices, and nothing else.",
    nothingShared,
  ]);
});

it("counts only the resources a grant gives", () => {
  expect(
    connectionInstructionsFor({
      ...empty,
      resources: [
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: "calendar" },
          tools: [],
          access: "read",
        },
      ],
    }),
  ).toContain(nothingShared);
});

it("leaves out the empty grant notice when anything was shared", () => {
  const grants: AgentGrant[] = [
    { scope: "everything" },
    { ...empty, tasks: true },
    { ...empty, files: [createId("device")] },
    { ...empty, resources: [{ kind: "browser-profile", profileId: createId("browserProfile") }] },
  ];
  for (const grant of grants) {
    expect(connectionInstructionsFor(grant)).not.toContain(nothingShared);
  }
});
