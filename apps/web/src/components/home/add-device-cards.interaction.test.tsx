// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuthSessionSummary } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import type { MachineSummary } from "@opensteer/protocol";
import { AddDeviceCards, addDeviceOffers } from "./add-device-cards.js";

let shell: Record<string, unknown>;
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
  client = new MockHostClient({ latencyMs: 0 });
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
}) {
  const snapshot = client.getSnapshot();
  shell = {
    deploymentAccess: null,
    desktopBridge: null,
    desktopDeployment: null,
    hostClient: withSessions(client, input.sessions),
    snapshot: {
      ...snapshot,
      identityConfig: {
        ...snapshot.identityConfig,
        portalOrigin:
          input.portalOrigin === undefined ? "https://app.opensteer.test" : input.portalOrigin,
      },
      machines: input.machines,
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<AddDeviceCards />));
  await act(async () => undefined);
  return container;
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

it("offers none while the company takes no other device", async () => {
  client.mockCompany("limited");
  await mount({ machines: [home], sessions: [computerSession] });
  expect(cardTitles()).toEqual([]);
});

it("offers a phone alone while the company takes no other computer", async () => {
  const refused = { computers: "Not allowed by Acme." };
  client.mockCompany("limited", { limits: { access: null, refused } });
  await mount({ machines: [home], sessions: [computerSession] });
  expect(cardTitles()).toEqual(["Add your phone"]);
});

it("offers a phone and another computer while the account has neither, each opening Add a device at its kind", async () => {
  await mount({ machines: [home], sessions: [computerSession] });
  expect(cardTitles()).toEqual(["Add your phone", "Add another computer"]);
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
  expect(
    [...document.querySelectorAll(".add-device__steps li")].map((step) => step.textContent),
  ).toContain("Sign in with the same Opensteer account.");
});

it("offers neither once a phone and another computer are among the devices", async () => {
  const container = await mount({
    machines: [
      home,
      machine({ id: "rnr_phone" as never, kind: "phone" }),
      machine({ id: "rnr_laptop" as never, kind: "computer", ownership: "mine" }),
    ],
    sessions: [computerSession],
  });
  expect(container.textContent).toBe("");
});

it("waits for the account's page to send a person to", async () => {
  const container = await mount({ machines: [home], sessions: [], portalOrigin: null });
  expect(container.textContent).toBe("");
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
