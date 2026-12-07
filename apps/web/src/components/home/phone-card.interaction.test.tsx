// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PhoneCard, phoneCardShown } from "./phone-card.js";

type Session = {
  id: string;
  current: boolean;
  form: "computer" | "mobile" | null;
  createdAt: string;
};

const shell = vi.hoisted(() => ({
  deploymentAccess: { account: { signInProvider: "apple" } } as unknown,
  hostClient: { rpc: { "sessions.list": vi.fn() } },
  snapshot: {
    deploymentId: "dep_6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    identityConfig: {
      deployment: { name: "Studio Mac" },
      portalOrigin: "https://app.opensteer.test",
    },
    machines: [] as unknown[],
  },
}));
vi.mock("../app-shell.js", () => ({ useShell: () => shell }));
vi.mock("../../desktop/places-context.js", () => ({ useDesktopPlaces: () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement;

const mac: Session = {
  id: "here",
  current: true,
  form: "computer",
  createdAt: "2026-12-01T00:00:00Z",
};
const phone: Session = {
  id: "p",
  current: false,
  form: "mobile",
  createdAt: "2026-12-02T00:00:00Z",
};

function sessions(list: readonly Session[]) {
  shell.hostClient.rpc["sessions.list"].mockResolvedValue({ ok: true, data: { sessions: list } });
}

async function mount() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<PhoneCard />));
  await act(async () => undefined);
}

beforeEach(() => {
  localStorage.clear();
  shell.snapshot.machines = [];
  shell.hostClient.rpc["sessions.list"].mockReset();
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
});

it("asks a computer with no phone to scan its code, with the sign-in provider hint", async () => {
  sessions([mac]);
  await mount();
  expect(container.textContent).toContain("Use Opensteer from your phone");
  expect(container.textContent).toContain("Scan with your phone's camera, then sign in.");
  const code = container.querySelector('svg[role="img"]');
  expect(code).not.toBeNull();
  expect(code?.getAttribute("aria-label")).toBe("Use Opensteer from your phone");
});

it("is gone for good once dismissed", async () => {
  sessions([mac]);
  await mount();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click(),
  );
  expect(container.textContent).not.toContain("Use Opensteer from your phone");
  act(() => root?.unmount());
  container.remove();
  await mount();
  expect(container.textContent).not.toContain("Use Opensteer from your phone");
});

it("never shows once a phone is among the devices, or on a phone", async () => {
  sessions([mac, phone]);
  await mount();
  expect(container.textContent).not.toContain("Use Opensteer from your phone");
});

it("decides from the devices and where it is read", () => {
  expect(phoneCardShown({ machines: [], sessions: [mac] })).toBe(true);
  expect(phoneCardShown({ machines: [], sessions: [{ ...mac, form: "mobile" as const }] })).toBe(
    false,
  );
  expect(phoneCardShown({ machines: [], sessions: [mac, phone] })).toBe(false);
  expect(
    phoneCardShown({ machines: [{ kind: "phone", phoneDisplay: null }], sessions: [mac] }),
  ).toBe(false);
  expect(
    phoneCardShown({ machines: [{ kind: "computer", phoneDisplay: null }], sessions: [mac] }),
  ).toBe(true);
});
