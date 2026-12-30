import {
  aiPlanMakers,
  includedAiModel,
  includedAiProvider,
  ModelSelectionSchema,
} from "@opensteer/core";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { expect, it } from "vitest";
import type { HostSnapshot } from "../host/client.js";
import type { ThreadPlacementOption } from "../host/thread-placement.js";
import {
  cloudFirstStarters,
  firstTaskIn,
  laptopCanBeShut,
  offersOwnAi,
  runsOnCloudComputer,
} from "./cloud-first-minutes.js";

function machine(kind: MachineSummary["kind"], patch: Partial<MachineSummary> = {}) {
  return MachineSummarySchema.parse({
    id: kind,
    kind,
    name: kind,
    ownership: "mine",
    allowedModules: ["browser", "shell"],
    modules: {},
    access: null,
    detail: null,
    device: { form: "laptop", platform: "macos" },
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: "2026-12-07T11:00:00.000Z",
    revocable: true,
    status: "online",
    ...patch,
  });
}

const cloud = {
  environments: [
    { id: "env_cloud", managedWorkspace: true },
    { id: "env_mac" },
  ] as unknown as HostSnapshot["environments"],
  identityConfig: { homeKind: "cloud-computer" } as HostSnapshot["identityConfig"],
  machines: [machine("home")],
};
const working = { environmentId: "env_cloud", pendingRequests: 0, status: "running" } as const;

it("leaves what about to the person, at the end of each first task", () => {
  for (const { text } of cloudFirstStarters) {
    expect(text).toMatch(/\S $/u);
    expect(text).not.toContain("{");
  }
});

it("asks for the source links in the reply to the daily page", () => {
  const text = cloudFirstStarters.find((starter) => starter.text.includes("every morning"))?.text;
  expect(text).toContain("List the source links in your reply, too.");
  expect(text).toMatch(/every morning at 7 \([^)]+\)\. It’s about $/u);
});

it("reads the first task from the address, and nothing from any other", () => {
  expect(firstTaskIn(`#job=${encodeURIComponent("News & weather, 100 %")}`)).toBe(
    "News & weather, 100 %",
  );
  expect(firstTaskIn("#job=%")).toBe("");
  expect(firstTaskIn(`#job=${"a".repeat(3_000)}`)).toHaveLength(2_000);
  expect(firstTaskIn("")).toBeNull();
  expect(firstTaskIn("#token=1")).toBeNull();
});

it("tells a Cloud Computer from a computer of the person's", () => {
  expect(runsOnCloudComputer(cloud)).toBe(true);
  expect(runsOnCloudComputer({ identityConfig: null })).toBe(false);
});

it("says the laptop may be shut only while nothing but the Cloud Computer can be at work", () => {
  expect(laptopCanBeShut(cloud, working)).toBe(true);
  expect(
    laptopCanBeShut({ ...cloud, machines: [machine("home"), machine("phone")] }, working),
  ).toBe(true);
  // It could be using that Mac's browser, files or apps.
  expect(
    laptopCanBeShut({ ...cloud, machines: [machine("home"), machine("computer")] }, working),
  ).toBe(false);
  expect(laptopCanBeShut(cloud, { ...working, environmentId: "env_mac" })).toBe(false);
  expect(laptopCanBeShut(cloud, { ...working, status: "idle" })).toBe(false);
  // It waits for an answer, so shutting the laptop would hold it up.
  expect(laptopCanBeShut(cloud, { ...working, pendingRequests: 1 })).toBe(false);
  expect(laptopCanBeShut({ ...cloud, identityConfig: { homeKind: "mac" } as never }, working)).toBe(
    false,
  );
});

it("offers an AI plan after the included AI finishes when no personal plan is ready", () => {
  const model = (providerId: string, modelId: string) =>
    ModelSelectionSchema.parse({ modelId, options: {}, providerId });
  const included = model(includedAiProvider, includedAiModel);
  const own = model("anthropic", includedAiModel);
  const free = model("opencode", "hy4-flash-free");
  const done = {
    environmentId: "env_cloud",
    latestRunCompletedAt: "2026-12-07T11:00:00.000Z",
    latestRunStatus: "completed",
    modelSelection: included,
    status: "idle",
  } as const;
  const placement = (modelSelection: ThreadPlacementOption["modelSelection"], available = true) =>
    ({ available, environmentId: "env_cloud", modelSelection }) as unknown as ThreadPlacementOption;
  const options = [placement(included), placement(free)];
  expect(offersOwnAi(cloud, done, options)).toBe(true);
  expect(offersOwnAi(cloud, done, [...options, placement(own, false)])).toBe(true);
  expect(offersOwnAi(cloud, done, [...options, placement(own)])).toBe(false);
  expect(offersOwnAi(cloud, { ...done, status: "running" }, options)).toBe(false);
  expect(offersOwnAi(cloud, { ...done, latestRunCompletedAt: null }, options)).toBe(false);
  expect(offersOwnAi(cloud, { ...done, latestRunStatus: "failed" }, options)).toBe(false);
  expect(offersOwnAi(cloud, { ...done, latestRunStatus: undefined }, options)).toBe(false);
  for (const modelSelection of [own, free, model(includedAiProvider, "another")]) {
    expect(offersOwnAi(cloud, { ...done, modelSelection }, options)).toBe(false);
  }
  expect(offersOwnAi(cloud, { ...done, environmentId: "env_mac" }, options)).toBe(false);
  // With every maker's plan off only a key would be left, which is no offer to make here.
  const off = (aiPlansOff: readonly string[]) => ({
    ...cloud,
    environments: cloud.environments.map((environment) => ({ ...environment, aiPlansOff })),
  });
  expect(offersOwnAi(off(["claude", "chatgpt"]), done, options)).toBe(true);
  expect(offersOwnAi(off(aiPlanMakers), done, options)).toBe(false);
});
