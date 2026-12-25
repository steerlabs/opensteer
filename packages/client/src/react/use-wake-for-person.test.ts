// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient } from "../host/client.js";
import type { ExecutionComputer } from "../host/execution-computers.js";
import { useWakeForPerson } from "./use-workspace-wake.js";

let root: ReturnType<typeof createRoot>;
let write: () => void;
const wake = vi.fn(async () => ({ ok: true, data: {} }));
const client = { rpc: { "machines.wakeWorkspace": wake } } as unknown as HostClient;
const environmentId = "env_00000000-0000-4000-8000-000000000001";
const asleep = {
  environmentId,
  online: false,
  canExecuteTasks: true,
  canWakeWorkspace: true,
} as unknown as ExecutionComputer;

function Page(props: { readonly computer: ExecutionComputer | null; readonly opens?: string }) {
  write = useWakeForPerson(client, props.computer, props.opens);
  return null;
}
const show = (opens?: string, computer: ExecutionComputer | null = asleep) =>
  act(async () => root.render(createElement(Page, { computer, ...(opens ? { opens } : {}) })));
/** Whether a click or key of the person's was a moment ago. */
const press = (isActive: boolean) => vi.stubGlobal("navigator", { userActivation: { isActive } });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wake.mockClear();
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("starts a sleeping computer once as the person opens a task there", async () => {
  press(true);
  await show("thr_1");
  await show("thr_1", { ...asleep });
  write();
  expect(wake.mock.calls).toEqual([[{ environmentId }]]);
});

it("lets a computer fall asleep under an open task that the person is clicking in", async () => {
  press(true);
  // The page names a computer that is up only where there are several.
  await show("thr_1", null);
  await show("thr_1");
  expect(wake).not.toHaveBeenCalled();
  await show("thr_2");
  expect(wake).toHaveBeenCalledOnce();
});

it("starts nothing for a page that comes back by itself, until the person writes", async () => {
  press(false);
  await show("thr_1");
  // A press somewhere on it later opens nothing.
  press(true);
  await show("thr_1", { ...asleep });
  expect(wake).not.toHaveBeenCalled();
  write();
  expect(wake).toHaveBeenCalledOnce();
});

it("starts nothing for a computer that is up, or a page that opens no task", async () => {
  press(true);
  await show("thr_1", { ...asleep, online: true });
  await show(undefined);
  expect(wake).not.toHaveBeenCalled();
});

it("takes the page itself for the tap on a phone, which knows no presses", async () => {
  vi.stubGlobal("navigator", {});
  await show("thr_1");
  expect(wake).toHaveBeenCalledOnce();
});
