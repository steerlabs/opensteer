import { expect, it } from "vitest";
import type { HostSnapshot } from "./client.js";
import { signInsAfterSwitch } from "./switch-sign-ins.js";

type Status = "ready" | "authentication-required" | "preparing";

/** A computer with its engines, and how each account there answered. */
const computer = (
  id: string,
  kind: "main" | "local",
  accounts: Readonly<Record<string, Status>>,
  patch: object = {},
) => ({
  environment: {
    id,
    kind,
    name: id,
    runnerId: `rnr_${id}`,
    connected: true,
    can: { executeTasks: true },
    harnessAuthenticationAllowed: true,
    harnessDrivers: ["claude", "codex"].map((driverKind) => ({
      accessModes: ["full-access"],
      driverKind,
      readiness: "ready",
      sources: [{ sourceId: "own", stateKinds: ["ambient"], fields: [] }],
    })),
    harnessCatalogs: Object.entries(accounts).map(([driverKind, status]) => ({
      capturedAt: "2026-12-26T01:00:00.000Z",
      connections: [],
      detail: "",
      harnessInstanceId: `${id}:${driverKind}`,
      models: [{ id: "m", label: "M", options: [], providerId: "p" }],
      setupMethods: [],
      status,
    })),
    ...patch,
  },
  harnesses: Object.keys(accounts).map((driverKind) => ({
    driverKind,
    enabled: true,
    environmentId: id,
    id: `${id}:${driverKind}`,
    isDefault: true,
    name: driverKind,
    sourceId: "own",
    stateKind: "ambient",
  })),
});
const thread = (harnessInstanceId: string, doneAt: string | null = null) => ({
  doneAt,
  harnessInstanceId,
  status: "idle",
});
const task = (harnessInstanceId: string) => ({ thread: thread(harnessInstanceId) });
const said = (
  there: ReturnType<typeof computer> | null,
  tasks: readonly string[] = ["old:claude", "old:codex"],
  left = false,
) => {
  const all = [
    computer("old", "main", { claude: "ready", codex: "ready" }),
    ...(there ? [there] : []),
  ];
  return signInsAfterSwitch(
    {
      environments: all.map(({ environment }) => environment),
      harnesses: all.flatMap(({ harnesses }) => harnesses),
      machines: [
        { id: "dev_new", name: "Studio", selfRunnerId: "rnr_new" },
        ...(left ? [{ id: "dev_left", leftBehind: true }] : []),
      ],
      // As a window has them that opened none: the running ones apart, the others in the list.
      activeTasks: tasks.slice(0, 1).map(task),
      tasks: { entries: tasks.slice(1).map(task) },
      // Opened here once, and done since.
      threads: ["old:claude", "old:codex"].map((id) => thread(id, "2026-12-26T02:00:00.000Z")),
    } as unknown as HostSnapshot,
    there ? "dev_new" : null,
  );
};

it("names the AI that tasks use and the other computer is not signed in to", () => {
  expect(
    said(computer("new", "local", { claude: "authentication-required", codex: "ready" })),
  ).toBe("Claude Code isn’t signed in on Studio. Tasks that use it wait until you sign in there.");
  // It has no account of either yet.
  expect(said(computer("new", "local", {}))).toBe(
    "Codex and Claude Code aren’t signed in on Studio. Tasks that use them wait until you sign in there.",
  );
  expect(said(null, ["old:codex"])).toBe(
    "Codex isn’t signed in on your Cloud Computer. Tasks that use it wait until you sign in there.",
  );
});

it("says nothing where nothing is missing, and nothing it doesn't know", () => {
  const ready = computer("new", "local", { claude: "ready", codex: "ready" });
  expect(said(ready)).toBeNull();
  // Signed in there, and no task uses the other one.
  expect(said(computer("new", "local", { claude: "ready" }), ["old:claude"])).toBeNull();
  expect(said(null, [])).toBeNull();
  // Still being checked, tasks off there, or a Cloud Computer that has its sign-ins from before.
  expect(said(computer("new", "local", { claude: "preparing" }), ["old:claude"])).toBeNull();
  expect(said(computer("new", "local", {}, { can: { executeTasks: false } }))).toBeNull();
  expect(said(null, ["old:claude"], true)).toBeNull();
});
