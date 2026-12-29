import {
  agentAccessOptions,
  agentAccessView,
  agentConsentFacts,
  availableBrowsers,
  canFoldAgentConsent,
  draftFromGrant,
  previewAccessChange,
  type AccessView,
  type AgentGrantDraft,
} from "@opensteer/client/access";
import { MockHostClient } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { agentUseSection } from "./agent-use-rows.js";
import { readAsDrawn } from "./read-as-drawn.test-support.js";

const client = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
const view = await client.getAccess();
const snapshot = client.getSnapshot();
const browser = availableBrowsers(snapshot, view);
const options = agentAccessOptions(snapshot);
client.dispose();
const empty = draftFromGrant({ scope: "selected", tasks: false, resources: [] });
function see(
  draft: AgentGrantDraft,
  from: AccessView = view,
  appearance: "consent" | "connected" = "consent",
) {
  const view = from;
  const page = agentAccessView(view, draft, "full-access", options);
  const facts = agentConsentFacts({ page, draft, browser, view, machines: snapshot.machines });
  const canFold = canFoldAgentConsent(facts);
  const section = agentUseSection({
    page,
    draft,
    browser,
    view,
    appearance,
    facts: appearance === "consent" ? facts : null,
    expanded: !canFold,
    disabled: false,
    machines: snapshot.machines,
    roster: null,
    onChange: () => {},
  });
  const visible = readAsDrawn(section.rows).flatMap((row) =>
    row.kind === "text" || row.kind === "toggle" ? [[row.label, row.detail].join(" ")] : [],
  );
  return { section, facts, canFold, visible };
}
const page = agentAccessView(view, empty, "full-access", options);
const main = page.devices.find((d) => d.main)!;
const air = page.devices.find((d) => d.title === "Alex's MacBook Pro")!;
const commands = "It can change files, run commands and use every browser here with its sign-ins.";
const browserApps = "In browser apps it can use every site you’re signed in to.";
const folders = "Selected folders only. Commands are off.";

it("shows another agent’s local browser as included and keeps the cloud browser separate", () => {
  const maker = { id: createId("agentConnection"), name: "Helper" };
  const runner = snapshot.machines.find((m) => m.id === main.deviceId)!.selfRunnerId!;
  const profile = (name: string, madeFor: string) => {
    const id = createId("browserProfile");
    return {
      id,
      name,
      madeFor,
      title: name,
      resource: { kind: "browser-profile" as const, profileId: id },
      deviceId: main.deviceId,
      device: null,
      detail: "",
      homeRunnerId: runner,
    };
  };
  const local = profile("Other local", createId("agentConnection"));
  const cloud = profile("Own cloud", maker.id);
  const profiles = [local, cloud];
  const draft = { ...empty, tasks: true, resources: [cloud.resource] };
  const draw = (from: AccessView) =>
    agentUseSection({
      page: agentAccessView(from, draft, "approval-required", { profiles, madeFor: maker }),
      draft,
      browser: { ...browser, profiles },
      cloudProfiles: new Set([cloud.id]),
      view: from,
      appearance: "connected",
      facts: null,
      expanded: false,
      disabled: false,
      machines: snapshot.machines,
      roster: null,
      connectionId: maker.id,
      onChange: () => {},
    });
  const section = draw(view);
  expect(section.rows.find((row) => row.label === local.name)).toMatchObject({
    kind: "text",
    detail: "Included with files and commands",
  });
  expect(section.rows.find((row) => row.label === cloud.name)).toMatchObject({
    kind: "toggle",
    value: true,
  });
  const older = draw({ ...view, reach: { devices: [], browsers: [] } });
  expect(older.rows.find((row) => row.label === cloud.name)).toMatchObject({ value: true });
});

it("leaves detailed controls open if a file grant cannot be represented", () => {
  const { section, canFold } = see({ ...empty, files: [createId("device")] });
  expect(canFold).toBe(false);
  expect(section.rows.some((row) => row.key === "more")).toBe(false);
});

it.each(["allow", "ask", "selected", "refuse"] as const)(
  "keeps the named computer’s %s file limits on the same row as its access",
  (rule) => {
    const from = previewAccessChange(view, { kind: "files", deviceId: air.deviceId, rule });
    const detail =
      rule === "selected" ? folders : rule === "refuse" ? "Blocked in Devices." : commands;
    for (const draft of [{ ...empty, files: [air.deviceId] }, air.whole.set(true)]) {
      const { visible, canFold } = see(draft, from);
      expect(canFold).toBe(true);
      const lines = visible.join(" ");
      expect(lines).toContain(air.title);
      expect(lines).toContain(detail);
      expect(lines.includes("if approved")).toBe(rule === "ask");
      expect(see(draft, from, "connected").visible.join(" ")).toContain(detail);
    }
    const all = see({ ...empty, scope: "everything" }, from);
    expect(all.visible.some((line) => line.includes(air.title + " " + detail))).toBe(
      rule !== "refuse",
    );
  },
);

it("shows the browser warning for all apps even when no browser is listed", () => {
  const from = previewAccessChange(view, {
    kind: "device",
    deviceId: main.deviceId,
    access: "allow",
    reset: true,
  });
  for (const grant of [main.computerUse!.set(true), main.whole.set(true)])
    expect(see(grant, from).visible.join(" ")).toContain(browserApps);
});
