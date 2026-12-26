// @vitest-environment happy-dom
import { MockHostClient, type MockCompanyScene } from "@opensteer/client/mock";
import { companyHomeSays } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../../app.js";
// Loaded only once a Home waits for its company; here it is on hand.
import "./company-gate.js";

const signIn = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("../settings/link-personal-account.js", async (original) => ({
  ...(await original<object>()),
  homeAccountCourier: () => signIn,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let client: MockHostClient;
let root: Root | undefined;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(window, "open").mockReturnValue({
    close: () => {},
    closed: false,
    document: document.implementation.createHTMLDocument(),
    location: { replace: () => {} },
  } as unknown as Window);
});
afterEach(() => {
  act(() => root?.unmount());
  client.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(
  scene?: MockCompanyScene,
  { account, portalOrigin }: { account?: "none"; portalOrigin?: string } = {},
) {
  client = new MockHostClient({
    company: { joinMs: 1_000, ...(account ? { account } : {}) },
    latencyMs: 0,
    ...(portalOrigin ? { portalOrigin } : {}),
  });
  if (scene) client.mockCompany(scene);
  client.connection.start();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<App hostClient={client} />));
  await pass(500);
}
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((entry) => entry.textContent === label);
const click = (label: string) => act(async () => button(label)!.click());

it("takes the whole window in the middle of work, joins, and gives it back", async () => {
  await open();
  expect(text()).toContain("New task");
  await act(async () => client.mockCompany("locked"));
  await pass(1_000);
  expect(text()).not.toContain("New task");
  // The keyboard and a screen reader land on what happened.
  expect(document.activeElement?.textContent).toBe("Join Acme to use Opensteer here");
  expect(button("Sign out…")?.disabled).toBe(false);

  await click("Join Acme");
  expect(text()).toContain("Continue in your browser");
  await pass(12_000);
  expect(client.connection.getSnapshot().phase).toBe("ready");
  expect(text()).toContain("New task");
});

it("connects again where the gate opened before the Home first said how it stands", async () => {
  await open();
  const ask = client.rpc["company.get"];
  let answer!: (value: Awaited<ReturnType<typeof ask>>) => void;
  const first = new Promise<Awaited<ReturnType<typeof ask>>>((resolve) => (answer = resolve));
  Object.assign(client.rpc, { "company.get": () => first });
  await act(async () => client.mockCompany("locked"));
  await pass(1_000);
  const retry = vi.spyOn(client.connection, "retry");
  await pass(6_000);
  expect(retry).not.toHaveBeenCalled();
  Object.assign(client.rpc, { "company.get": ask });
  await act(async () =>
    answer({ ok: true, data: { company: null, joining: null, finishOn: null } }),
  );
  expect(retry).toHaveBeenCalledTimes(1);
});

it("opens on the company's screen, and can still sign out", async () => {
  await open("locked-ended");
  expect(text()).toContain("Opensteer is stopped on this computer");
  expect(document.querySelector<HTMLAnchorElement>("a[href*='help.acme']")?.textContent).toBe(
    "Get help from Acme",
  );
  await click("Sign out…");
  const dialog = document.querySelector('[role="dialog"]')!;
  // Its agents are stopped: the usual word that they keep running would be wrong.
  expect(dialog.textContent).not.toContain("keep running");
  await click("Sign out");
  await pass(1_000);
  expect(client.getSnapshot().session).toBe("authentication-required");
  expect(text()).not.toContain("Opensteer is stopped");
});

it("signs an Opensteer without an account in from the gate, then lets it join", async () => {
  await open("locked", { account: "none", portalOrigin: "https://app.opensteer.example" });
  expect(button("Sign in to Opensteer")).toBeUndefined();
  await click("Join Acme");
  await pass(100);
  expect(text()).toContain("Sign in to Opensteer with your work account first.");
  // One way on at a time: the Home refused to join before this.
  expect(button("Join Acme")).toBeUndefined();

  signIn.mockRejectedValueOnce(new Error("closed"));
  await click("Sign in to Opensteer");
  await pass(100);
  expect(text()).toContain("Adding it didn’t finish. Try again.");

  signIn.mockImplementationOnce(async () =>
    client.connectRemoteAccess("https://ann.connect.example"),
  );
  await click("Sign in to Opensteer");
  await pass(100);
  expect(text()).not.toContain("with your work account first");
  await click("Join Acme");
  await pass(12_000);
  expect(client.connection.getSnapshot().phase).toBe("ready");
});

it("says only that the rules can't be used while they can't, and goes on once they can", async () => {
  await open("locked", { account: "none", portalOrigin: "https://app.opensteer.example" });
  await click("Join Acme");
  await pass(100);
  expect(button("Sign in to Opensteer")).not.toBeUndefined();

  const problem = companyHomeSays.unusable("settings.json is not valid JSON.");
  await act(async () => client.mockCompany("locked", { status: "untrusted", problem }));
  await pass(6_000);
  const gate = document.querySelector(".setup-frame")!;
  expect(gate.querySelector("h1")?.textContent).toBe("Opensteer is stopped on this computer");
  expect(gate.textContent).toContain(problem);
  expect(gate.textContent).toContain("Get help from Acme");
  // Nothing the person does here helps: no join, nothing of what it means, no sign-in.
  expect(gate.textContent).not.toMatch(/Join|Acme can|Acme may|with your work account/u);
  expect([...gate.querySelectorAll("button")].map((each) => each.textContent)).toEqual([
    "Sign out…",
  ]);

  await act(async () => client.mockCompany("locked"));
  await pass(6_000);
  expect(text()).toContain("Join Acme to use Opensteer here");
});

it("says where to sign in when this browser can't", async () => {
  await open("locked", { account: "none" });
  await click("Join Acme");
  await pass(100);
  expect(text()).toContain("Open the Opensteer app on this computer and sign in there.");
  expect(button("Sign in to Opensteer")).toBeUndefined();
  // Signed in there, the person goes on here.
  await act(async () => client.connectRemoteAccess("https://ann.connect.example"));
  await click("Join Acme");
  expect(text()).toContain("Continue in your browser");
});
