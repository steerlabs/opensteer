// @vitest-environment happy-dom
import { MemoryRouter } from "react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AuthSessionSummary } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import type { MachineSummary } from "@opensteer/protocol";
import { PersonalResourceDataSchema } from "@opensteer/protocol/resources";
import { AddDeviceCards, addDeviceOffers } from "./add-device-cards.js";
import { loadTheRest } from "../later.js";

// What these tests are about comes after the first download.
beforeAll(loadTheRest);

let shell: Record<string, unknown> & { snapshot: object };
vi.mock("../app-shell.js", () => ({ useOptionalShell: () => shell, useShell: () => shell }));
vi.mock("../../desktop/places-context.js", () => ({ useDesktopPlaces: () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient;
let home: MachineSummary;

const computerSession = { form: "computer" } as AuthSessionSummary;
const phoneSession = { form: "mobile" } as AuthSessionSummary;
const machine = (overrides: Partial<MachineSummary>): MachineSummary => ({
  ...home,
  ...overrides,
});

beforeEach(async () => {
  client = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
  await client.load();
  home = client.getSnapshot().machines.find(({ kind }) => kind === "home")!;
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  client.dispose();
  document.body.innerHTML = "";
});

async function mount(input: {
  readonly machines: readonly MachineSummary[];
  readonly sessions: readonly AuthSessionSummary[];
  readonly portalOrigin?: string | null;
  readonly cloud?: "guest" | "ordinary";
}) {
  const snapshot = client.getSnapshot();
  const data = PersonalResourceDataSchema.parse({
    kind: "environment",
    environments: snapshot.environments.map((env) => ({
      ...env,
      ...(input.cloud ? { managedWorkspace: true } : {}),
      ...(input.cloud === "guest" && env.kind === "main" ? { guestComputer: true } : {}),
    })),
  });
  if (data.kind !== "environment") throw new Error("Expected environments");
  shell = {
    deploymentAccess: null,
    desktopBridge: null,
    desktopDeployment: null,
    hostClient: withSessions(client, input.sessions),
    snapshot: {
      ...snapshot,
      environments: data.environments,
      identityConfig: {
        ...snapshot.identityConfig,
        ...(input.cloud ? { homeKind: "cloud-computer" } : {}),
        portalOrigin:
          input.portalOrigin === undefined ? "https://app.opensteer.test" : input.portalOrigin,
      },
      machines: input.machines,
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await draw();
  return async (machines: readonly MachineSummary[]) => {
    shell.snapshot = { ...shell.snapshot, machines };
    await draw();
  };
}

async function draw() {
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <AddDeviceCards />
      </MemoryRouter>,
    ),
  );
  await act(async () => undefined);
}

/** The mock Home, answering which devices are signed in with `sessions`. */
function withSessions(host: MockHostClient, sessions: readonly AuthSessionSummary[]) {
  const list = async () => ({ data: { sessions }, ok: true });
  const rpc = new Proxy(host.rpc, {
    get: (target, key) => (key === "sessions.list" ? list : Reflect.get(target, key)),
  });
  return new Proxy(host, {
    get: (target, key) => {
      if (key === "rpc") return rpc;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const cardTitles = () =>
  [...document.querySelectorAll(".add-device-card__title")].map((title) => title.textContent);

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.startsWith(label),
  );
  if (!found) throw new Error(`No button ${label}: ${document.body.textContent ?? ""}`);
  return found;
}

it("offers Connect first on a fresh Home, independently of device sign-in", async () => {
  client.dispose();
  client = new MockHostClient({ latencyMs: 0, connections: [] });
  await client.load();
  await mount({
    machines: [machine({ device: { form: "laptop", platform: "macos" } })],
    sessions: [],
  });
  const title = "Connect an agent";
  await vi.waitFor(() =>
    expect(cardTitles()).toEqual([title, "Add your phone", "Add another computer"]),
  );
  expect(button(title).textContent).toContain("ChatGPT, Claude or any other agent.");
  await act(async () => button(title).click());
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Connect"),
  );
});
it.each(["guest", "ordinary"] as const)(
  "offers devices only while a Mac is registered on the Cloud Computer (%s)",
  async (cloud) => {
    const update = await mount({ cloud, machines: [home], sessions: [] });
    expect(cardTitles()).toEqual(["Connect an agent"]);
    const mac = machine({
      id: "rnr_laptop",
      kind: "computer",
      device: { form: "laptop", platform: "macos" },
      ownership: "mine",
      status: "offline",
    });
    await update([home, mac]);
    expect(cardTitles()).toEqual(["Connect an agent", "Add your phone"]);
    await act(async () => button("Add your phone").click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    await update([home]);
    expect(cardTitles()).toEqual(["Connect an agent"]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await update([home, mac]);
    expect(cardTitles()).toEqual(["Connect an agent", "Add your phone"]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  },
);

it("offers none while the company takes no other device", async () => {
  client.dispose();
  client = new MockHostClient({ latencyMs: 0, connections: [] });
  await client.load();
  client.mockCompany("limited");
  await mount({ machines: [home], sessions: [computerSession] });
  expect(cardTitles()).toEqual([]);
});

it("keeps Connect beside the phone when only other computers are refused", async () => {
  const refused = { computers: "Not allowed by Acme." };
  client.mockCompany("limited", { limits: { says: [], refused } });
  await mount({ machines: [home], sessions: [computerSession] });
  expect(cardTitles()).toEqual(["Connect an agent", "Add your phone"]);
});

it("opens the phone step directly and offers a choice for another computer", async () => {
  await mount({ machines: [home], sessions: [computerSession] });
  expect(cardTitles()).toEqual(["Connect an agent", "Add your phone", "Add another computer"]);
  expect(button("Add your phone").textContent).toContain("Start and watch tasks from anywhere.");
  expect(button("Add another computer").textContent).toContain("Sign in there with this account.");

  await act(async () => button("Add your phone").click());
  expect(document.querySelector(".dialog__title")?.textContent).toBe("Add a phone");
  expect(document.body.textContent).toContain(
    "Scan this with your phone’s camera to get Opensteer and sign in.",
  );
  await act(async () => button("Cancel").click());
  expect(document.querySelector(".dialog")).toBeNull();

  await act(async () => button("Add another computer").click());
  expect(document.querySelector(".dialog__title")?.textContent).toBe("Add a device");
  expect(document.querySelector(".add-device__steps")).toBeNull();
  expect(button("Phone")).toBeDefined();
  await act(async () => button("Mac").click());
  expect(
    [...document.querySelectorAll(".add-device__steps li")].map((step) => step.textContent),
  ).toContain("Sign in with the same Opensteer account.");
});

it("keeps Connect when an agent, phone and another computer are already there", async () => {
  await mount({
    machines: [
      home,
      machine({ id: "rnr_phone" as never, kind: "phone" }),
      machine({ id: "rnr_laptop" as never, kind: "computer", ownership: "mine" }),
    ],
    sessions: [computerSession],
  });
  expect(cardTitles()).toEqual(["Connect an agent"]);
});

it("offers Connect independently of the account's device page", async () => {
  await mount({ machines: [home], sessions: [], portalOrigin: null });
  expect(cardTitles()).toEqual(["Connect an agent"]);
});

it("decides from the devices: a phone by Device or signed-in app, a computer by Devices' own list", () => {
  const laptop = machine({ id: "rnr_laptop" as never, kind: "computer", ownership: "mine" });
  // A Deployment's own service is not a computer a person added.
  const relay = machine({
    allowedModules: ["browser"],
    capabilities: undefined,
    id: "rnr_relay" as never,
    kind: "computer",
    ownership: "deployment",
  });
  const offers = (machines: readonly MachineSummary[], sessions: AuthSessionSummary[] | null) =>
    addDeviceOffers({ machines, sessions });
  expect(offers([home], [computerSession])).toEqual(["phone", "mac"]);
  // Until the signed-in devices are read, the phone waits rather than showing and going.
  expect(offers([home], null)).toEqual(["mac"]);
  expect(offers([home], [computerSession, phoneSession])).toEqual(["mac"]);
  expect(offers([home, machine({ kind: "agent-phone" })], [])).toEqual(["mac"]);
  expect(offers([home, laptop], [])).toEqual(["phone"]);
  expect(offers([home, relay], [])).toEqual(["phone", "mac"]);
});
