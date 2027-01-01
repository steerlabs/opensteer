import { HostTransportError } from "@opensteer/client/connections";
// @vitest-environment happy-dom
import { act, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { TRIGGER_SCRIPT_UPDATE_REASON } from "@opensteer/triggers/models";
import {
  HostClientRequestError,
  formatMoment,
  schedulesClient,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import { conversationPath } from "../../ui-utils.js";
import { SettingsLayerContext } from "../workspace/navigation.js";
import { AutomationDetailPage } from "./automation-detail.js";
import { AutomationsPage } from "./automations-page.js";
import { AutomationEditorPage } from "./automation-editor.js";

const harness = vi.hoisted(() => ({
  client: null as unknown as HostClient,
  done: vi.fn(),
  failed: vi.fn(),
}));
let back!: () => void;
let openSettings!: (open: boolean) => void;
function UnderSettings({ children }: { readonly children: ReactNode }) {
  const navigate = useNavigate();
  back = () => void navigate(-1);
  const [open, setOpen] = useState(false);
  openSettings = setOpen;
  return <SettingsLayerContext value={{ open } as never}>{children}</SettingsLayerContext>;
}
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    openMobileNavigation: () => {},
  }),
}));
vi.mock(import("../workspace/workspace-context.js"), async (original) => ({
  ...(await original()),
  useWorkspace: () => ({ nav: { openConversation: vi.fn() } }) as never,
}));
vi.mock("../start-task.js", () => ({ useStartTask: () => vi.fn() }));
vi.mock("../pop-up.js", () => ({
  usePopUps: () => ({ done: harness.done, failed: harness.failed }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  harness.done.mockClear();
  harness.failed.mockClear();
  document.body.replaceChildren();
});
async function mount(kind: "cron" | "at" | "overdue" | "watch" | "morning" = "cron") {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const triggers = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers;
  const trigger = triggers.find((t) => {
    if (kind === "morning") return t.name === "Morning email summary";
    if (kind === "watch") return t.kind === "watch" && t.status === "active";
    if (t.source.kind !== "schedule") return false;
    return kind === "overdue"
      ? t.source.schedule.kind === "at" && t.nextFireAt === null
      : t.source.schedule.kind === kind && t.nextFireAt !== null;
  })!;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[`/automations/${trigger.id}`]}>
        <UnderSettings>
          <Routes>
            <Route path="/automations" element={<h1>Automations</h1>} />
            <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
            <Route path="/automations/:triggerId/edit" element={<AutomationEditorPage />} />
          </Routes>
        </UnderSettings>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(node.textContent).toContain(trigger.name), { timeout: 2000 });
  return { node, trigger };
}
function button(node: HTMLElement, name: string) {
  return [...node.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
}
async function openEditor(node: HTMLElement, triggerId: string) {
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${triggerId}/edit"]`)!.click(),
  );
  return vi.waitFor(() => {
    const found = node.querySelector("form");
    if (!found) throw new Error("The editor never opened");
    return found;
  });
}

async function editField(form: HTMLFormElement, label: string, value: string) {
  const field = [...form.querySelectorAll("label")]
    .find((item) => item.querySelector(".field__label")?.textContent === label)!
    .querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

const fiveFields =
  "Use five fields (minute, hour, day, month and weekday), for example 0 9 * * MON-FRI.";

it("explains the five fields in the editor and sends only the corrected schedule", async () => {
  const { node, trigger } = await mount();
  const form = await openEditor(node, trigger.id);
  const dispatch = vi.spyOn(client, "dispatch");
  const field = await editField(form, "Cron expression", "  9  * * MON-FRI  ");
  expect.soft(field.closest("label")?.querySelector(".field__hint")?.textContent).toBe(fiveFields);
  await act(async () => form.requestSubmit());
  expect(dispatch).not.toHaveBeenCalled();
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(fiveFields);
  for (const expression of ["@daily", "30 0 9 * * *", "0 9 * * MON-FRI"]) {
    await editField(form, "Cron expression", expression);
    expect(form.textContent).not.toContain(fiveFields);
  }
  await act(async () => form.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
    type: "trigger.update",
    input: { source: { schedule: { expression: "0 9 * * MON-FRI" } } },
  });
});

it("keeps a saved short schedule on rename and checks changes to its time or zone", async () => {
  const { node, trigger } = await mount();
  const schedule = { kind: "cron", expression: "9 * * *", timezone: "UTC" } as const;
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "saved-short-schedule",
      triggerId: trigger.id,
      type: "trigger.update",
      input: {
        expectedRevisionId: trigger.currentRevisionId,
        source: { kind: "schedule", schedule },
      },
    });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  const saved = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(node.textContent).toContain(
    "This schedule is missing a part, so it runs once at the first matching time. Check it.",
  );
  expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(
    saved.trigger.nextFireAt,
  );
  const form = await openEditor(node, trigger.id);
  const dispatch = vi.spyOn(client, "dispatch");
  expect(form.textContent).not.toContain(fiveFields);
  expect(form.textContent).not.toContain("This schedule is missing a part");
  await editField(form, "Time zone", "Europe/Berlin");
  await act(async () => form.requestSubmit());
  expect(dispatch).not.toHaveBeenCalled();
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(fiveFields);
  await editField(form, "Time zone", schedule.timezone);
  await editField(form, "Cron expression", "8 * * *");
  expect(form.textContent).toContain(fiveFields);
  await editField(form, "Cron expression", schedule.expression);
  await editField(form, "Name", "At nine");
  expect(form.textContent).not.toContain(fiveFields);
  await act(async () => form.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  const renamed = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(renamed.trigger.name).toBe("At nine");
  expect(renamed.trigger.nextFireAt).toBe(saved.trigger.nextFireAt);
  expect(renamed.revision.source).toEqual({ kind: "schedule", schedule });
  expect(dispatch.mock.calls[0]?.[0]).not.toHaveProperty("input.source");
});

/** Saves in the editor; the new version redraws the form before the answer, which waits. */
async function saveHeld() {
  const { node, trigger } = await mount();
  const form = await openEditor(node, trigger.id);
  const answer = Promise.withResolvers<void>();
  const dispatch = client.dispatch.bind(client);
  vi.spyOn(client, "dispatch").mockImplementation((async (command: never) => {
    const result = await dispatch(command);
    await schedulesClient(client).detail(trigger.id).refresh();
    await answer.promise;
    return result;
  }) as never);
  await act(async () => form.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBe(form));
  return { answer, node };
}

it("goes back to the automation once its code is saved, though the new version redraws the form first", async () => {
  const { answer, node } = await saveHeld();
  await act(async () => answer.resolve());
  expect(node.querySelector("form")).toBeNull();
  expect(node.textContent).toContain("Where it runs and talks to you");
});

it("stays when Settings was opened over the editor meanwhile", async () => {
  const { answer, node } = await saveHeld();
  await act(async () => openSettings(true));
  await act(async () => answer.resolve());
  expect(node.querySelector("form")).not.toBeNull();
});

it("opens the code editor once the connection returns, after a read the outage interrupted", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const trigger = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers.find(
    (t) => t.source.kind === "schedule" && t.source.schedule.kind === "cron",
  )!;
  const read = client.rpc["triggers.get"];
  let reachable = false;
  Object.defineProperty(client, "rpc", {
    value: new Proxy(client.rpc, {
      get(target, key) {
        if (key !== "triggers.get") return Reflect.get(target, key);
        return async (input: { triggerId: string }) => {
          if (!reachable) throw new HostTransportError("unreachable");
          return read(input);
        };
      },
    }),
  });
  client.connection.stop();
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[`/automations/${trigger.id}/edit`]}>
        <Routes>
          <Route path="/automations/:triggerId/edit" element={<AutomationEditorPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await act(async () => undefined);
  expect(node.querySelector("form")).toBeNull();
  expect(node.querySelector('[role="alert"]')).toBeNull();
  reachable = true;
  await act(async () => client.connection.start());
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull(), { timeout: 2000 });

  // A time zone is no name until its last letter is typed: the page has to stand that.
  const zone = [...node.querySelectorAll("label")]
    .find((label) => label.textContent === "Time zone")!
    .querySelector("input")!;
  await act(async () => {
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
    set!.call(zone, "America/Los_Angele");
    zone.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(node.querySelector("form")?.textContent).toContain("(America/Los_Angele)");
});

async function pausedAutomation(kind: "cron" | "at") {
  const { node, trigger } = await mount(kind);
  await act(async () => {
    await schedulesClient(client).act(trigger.id, "pause");
  });
  await vi.waitFor(() => expect(button(node, "Resume")).toBeDefined());
  return { node, trigger };
}

it("keeps the opening revision in Change time until the reminder is reopened", async () => {
  const { node, trigger } = await mount("at");
  const read = async () =>
    unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]');
  const choose = async (time: string) => {
    const input = field()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, time);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const first = await read();
  const draft = "2099-06-12T11:00";
  const other = "2099-06-12T13:00";
  const at = new Date(other).toISOString();
  await act(async () => button(node, "Change time").click());
  await choose(draft);

  // Another device saves while the field is open. When refreshes under the draft.
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "move-reminder-elsewhere",
      input: {
        expectedRevisionId: first.revision.id,
        source: { kind: "schedule", schedule: { kind: "at", at } },
      },
      triggerId: trigger.id,
      type: "trigger.update",
    });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(at);
  expect(field()?.value).toBe(draft);
  const newer = await read();
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button(node, "Save time").click());
  await expect(dispatch.mock.results[0]!.value).rejects.toMatchObject({ code: "conflict" });
  expect((await read()).revision.id).toBe(newer.revision.id);
  expect(harness.done).not.toHaveBeenCalled();
  expect(field()?.value).toBe(draft);
  expect(node.textContent).toContain("Cancel and reopen Change time");

  await act(async () => button(node, "Cancel").click());
  expect(field()).toBeNull();
  await act(async () => button(node, "Change time").click());
  expect(field()?.value).toBe(other);
  expect(node.textContent).not.toContain("Cancel and reopen Change time");
  await choose(draft);
  await act(async () => button(node, "Save time").click());
  await vi.waitFor(() => expect(field()).toBeNull());
  expect((await read()).trigger.nextFireAt).toBe(new Date(draft).toISOString());
  expect(harness.done).toHaveBeenCalledWith(expect.stringMatching(/^Moved to /));
});

it("refreshes and explains recovery when Change time conflicts before a redraw", async () => {
  const { node, trigger } = await mount("at");
  const get = client.rpc["triggers.get"];
  const read = async () => unwrapRpcResult(await get({ triggerId: trigger.id }));
  const click = async (name: string) => act(async () => button(node, name).click());
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]');
  const choose = async (time: string) => {
    const input = field()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, time);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  // Part 1: conflict arrives before any refresh; Save fetches current detail and keeps draft.
  const firstResult = await get({ triggerId: trigger.id });
  const first = unwrapRpcResult(firstResult);
  let frozenResponse: Awaited<ReturnType<typeof get>> | null = null;
  Object.defineProperty(client, "rpc", {
    value: new Proxy(client.rpc, {
      get(target, key) {
        if (frozenResponse !== null && key === "triggers.get") return async () => frozenResponse;
        return Reflect.get(target, key);
      },
    }),
  });

  await click("Change time");
  await choose("2099-06-12T11:00");
  frozenResponse = firstResult;
  const remoteOne = new Date("2099-06-12T13:00").toISOString();
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "move-before-refresh-1",
      input: {
        expectedRevisionId: first.revision.id,
        source: { kind: "schedule", schedule: { kind: "at", at: remoteOne } },
      },
      triggerId: trigger.id,
      type: "trigger.update",
    });
  });
  expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(
    first.trigger.nextFireAt,
  );
  // Now the server read is live again, but the page still displays the pre-change detail.
  frozenResponse = null;
  const dispatch = vi.spyOn(client, "dispatch");
  await click("Save time");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ expectedRevisionId: first.revision.id }),
    }),
  );
  await expect(dispatch.mock.results[0]!.value).rejects.toMatchObject({ code: "conflict" });
  expect(field()?.value).toBe("2099-06-12T11:00");
  expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(remoteOne);
  expect(node.textContent).toContain("Cancel and reopen Change time");
  expect(harness.done).not.toHaveBeenCalled();

  // Toggling Change time closes and resets opening state so reopening shows 13:00.
  await click("Change time");
  expect(field()).toBeNull();
  await click("Change time");
  expect(field()?.value).toBe("2099-06-12T13:00");
  expect(node.textContent).not.toContain("Cancel and reopen Change time");

  // Part 2: triggers.get stays stale during conflict; guidance accounts for waiting to refresh.
  const secondResult = await get({ triggerId: trigger.id });
  const second = unwrapRpcResult(secondResult);
  frozenResponse = secondResult;

  await choose("2099-06-12T15:00");
  const remoteTwo = new Date("2099-06-12T16:00").toISOString();
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "move-before-refresh-2",
      input: {
        expectedRevisionId: second.revision.id,
        source: { kind: "schedule", schedule: { kind: "at", at: remoteTwo } },
      },
      triggerId: trigger.id,
      type: "trigger.update",
    });
  });
  const third = await read();
  harness.failed.mockClear();
  dispatch.mockClear();

  await click("Save time");
  await expect(dispatch.mock.results[0]!.value).rejects.toMatchObject({ code: "conflict" });
  expect(field()?.value).toBe("2099-06-12T15:00");
  expect(node.textContent).toContain("Wait for it to refresh");
  expect(node.textContent).toContain("Cancel and reopen Change time");
  expect(JSON.stringify(harness.failed.mock.calls)).toContain("Cancel and reopen Change time");

  // Repeat Save while still stale conflicts again without overwriting remoteTwo.
  await click("Save time");
  expect(dispatch).toHaveBeenCalledTimes(2);
  await expect(dispatch.mock.results[1]!.value).rejects.toMatchObject({ code: "conflict" });
  expect((await read()).revision.id).toBe(third.revision.id);
  expect(field()?.value).toBe("2099-06-12T15:00");

  // Unfreeze and refresh -> When updates to 16:00, Cancel and reopen loads 16:00, Save succeeds.
  frozenResponse = null;
  await click("Refresh");
  expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(remoteTwo);
  expect(field()?.value).toBe("2099-06-12T15:00");
  expect(node.textContent).toContain("Cancel and reopen Change time");

  await click("Cancel");
  expect(field()).toBeNull();
  await click("Change time");
  expect(field()?.value).toBe("2099-06-12T16:00");
  await choose("2099-06-12T17:00");
  await click("Save time");
  await vi.waitFor(() => expect(field()).toBeNull());
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ expectedRevisionId: third.revision.id }),
    }),
  );
  expect((await read()).trigger.nextFireAt).toBe(new Date("2099-06-12T17:00").toISOString());
  expect(harness.done).toHaveBeenCalledTimes(1);
});

it("does not warn or double-dispatch when Change time redraws while saving", async () => {
  const { node, trigger } = await mount("at");
  const click = async (name: string) => act(async () => button(node, name).click());
  await click("Change time");
  const input = node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "2099-06-12T11:00",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const hold = Promise.withResolvers<void>();
  const rawDispatch = client.dispatch.bind(client);
  const spy = vi.spyOn(client, "dispatch").mockImplementation((async (command: never) => {
    const result = await rawDispatch(command);
    await schedulesClient(client).detail(trigger.id).refresh();
    await hold.promise;
    return result;
  }) as never);
  await click("Save time");
  expect(button(node, "Saving…").disabled).toBe(true);
  await click("Saving…");
  expect(spy).toHaveBeenCalledTimes(1);
  expect(node.textContent).not.toContain("Cancel and reopen");
  expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(
    new Date(input.value).toISOString(),
  );
  await act(async () => hold.resolve());
  expect(node.querySelector('input[type="datetime-local"]')).toBeNull();
  expect(harness.done).toHaveBeenCalledTimes(1);
});

it("prevents overlapping submits via Enter and ignores late conflict or success after Cancel and reopen", async () => {
  const { node, trigger } = await mount("at");
  const get = client.rpc["triggers.get"];
  const click = async (name: string) => act(async () => button(node, name).click());
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]');
  const choose = async (time: string) => {
    const input = field()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, time);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  let frozenResponse: Awaited<ReturnType<typeof get>> | null = null;
  Object.defineProperty(client, "rpc", {
    value: new Proxy(client.rpc, {
      get(target, key) {
        if (frozenResponse !== null && key === "triggers.get") return async () => frozenResponse;
        return Reflect.get(target, key);
      },
    }),
  });

  // Path A: pressing Enter (submitting the form) while a save is pending must not double-dispatch.
  const rawDispatch = client.dispatch.bind(client);
  let gate: PromiseWithResolvers<void> | null = null;
  const spy = vi.spyOn(client, "dispatch").mockImplementation((async (command: never) => {
    const currentGate = gate;
    if (currentGate) await currentGate.promise;
    return rawDispatch(command);
  }) as never);

  await click("Change time");
  await choose("2099-06-12T11:00");
  gate = Promise.withResolvers<void>();
  await click("Save time");
  expect(spy).toHaveBeenCalledTimes(1);
  // Enter inside the datetime-local input dispatches a form submit event even while Save is disabled.
  await act(async () => {
    node
      .querySelector("form.automation-time")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(spy).toHaveBeenCalledTimes(1);
  const firstGate = gate;
  gate = null;
  await act(async () => firstGate.resolve());
  await vi.waitFor(() => expect(field()).toBeNull());
  expect(harness.done).toHaveBeenCalledTimes(1);
  expect(harness.failed).not.toHaveBeenCalled();

  // Reopening after success has no latched conflict banner.
  await click("Change time");
  expect(field()?.value).toBe("2099-06-12T11:00");
  expect(node.textContent).not.toContain("changed elsewhere");
  expect(button(node, "Refresh")).toBeUndefined();

  // Path B: Cancel while a conflicting save is in flight must not latch conflict onto the next open.
  const beforeConflict = await get({ triggerId: trigger.id });
  const revBeforeConflict = unwrapRpcResult(beforeConflict).revision.id;
  await choose("2099-06-12T12:00");
  frozenResponse = beforeConflict;
  const remoteAt = new Date("2099-06-12T13:00").toISOString();
  await act(async () => {
    await rawDispatch({
      idempotencyKey: "remote-before-cancel",
      input: {
        expectedRevisionId: revBeforeConflict,
        source: { kind: "schedule", schedule: { kind: "at", at: remoteAt } },
      },
      triggerId: trigger.id,
      type: "trigger.update",
    });
  });

  gate = Promise.withResolvers<void>();
  harness.failed.mockClear();
  await click("Save time");
  await click("Cancel");
  expect(field()).toBeNull();
  frozenResponse = null;
  const secondGate = gate;
  gate = null;
  await act(async () => secondGate.resolve());
  await vi.waitFor(() =>
    expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(remoteAt),
  );
  expect(JSON.stringify(harness.failed.mock.calls)).not.toContain("Cancel and reopen");
  await click("Change time");
  expect(field()?.value).toBe("2099-06-12T13:00");
  expect(node.textContent).not.toContain("changed elsewhere");
  expect(node.textContent).not.toContain("Cancel and reopen");
  expect(button(node, "Refresh")).toBeUndefined();

  // Path C: Cancel while a succeeding save is in flight keeps the form closed and reopens cleanly.
  await choose("2099-06-12T14:00");
  gate = Promise.withResolvers<void>();
  await click("Save time");
  await click("Cancel");
  expect(field()).toBeNull();
  expect(button(node, "Change time").disabled).toBe(true);
  const thirdGate = gate;
  gate = null;
  await act(async () => thirdGate.resolve());
  await vi.waitFor(() =>
    expect(node.querySelector(".automation-facts time")?.getAttribute("datetime")).toBe(
      new Date("2099-06-12T14:00").toISOString(),
    ),
  );
  expect(field()).toBeNull();
  expect(button(node, "Change time").disabled).toBe(false);
  await click("Change time");
  expect(field()?.value).toBe("2099-06-12T14:00");
  expect(node.textContent).not.toContain("changed elsewhere");
  expect(node.textContent).not.toContain("Cancel and reopen");
});

it("handles pre-refresh conflict on cron switch, needsRepair, and archive without latching open", async () => {
  const { node, trigger } = await mount("at");
  const get = client.rpc["triggers.get"];
  const click = async (name: string) => act(async () => button(node, name).click());
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]');
  const choose = async (time: string) => {
    const input = field()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, time);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  let overrideGet: (() => Promise<Awaited<ReturnType<typeof get>>>) | null = null;
  Object.defineProperty(client, "rpc", {
    value: new Proxy(client.rpc, {
      get(target, key) {
        if (overrideGet !== null && key === "triggers.get") return overrideGet;
        return Reflect.get(target, key);
      },
    }),
  });

  // Part A: another device switches the reminder from one-shot (at) to repeating (cron).
  const firstResult = await get({ triggerId: trigger.id });
  const first = unwrapRpcResult(firstResult);
  await click("Change time");
  await choose("2099-06-12T11:00");
  overrideGet = async () => firstResult;
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "switch-at-to-cron",
      input: {
        expectedRevisionId: first.revision.id,
        source: {
          kind: "schedule",
          schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
        },
      },
      triggerId: trigger.id,
      type: "trigger.update",
    });
  });
  overrideGet = null;
  harness.failed.mockClear();
  await click("Save time");
  expect(field()).toBeNull();
  expect(button(node, "Change time")).toBeUndefined();
  expect(harness.failed).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(harness.failed.mock.calls)).not.toContain("Cancel and reopen");
  expect(JSON.stringify(harness.failed.mock.calls)).toContain("no longer be rescheduled");

  // Switching back to one-shot later must NOT pop ChangeTimeForm open unprompted.
  const cronDetail = unwrapRpcResult(await get({ triggerId: trigger.id }));
  const backAt = new Date("2099-06-12T16:00").toISOString();
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "switch-cron-back-to-at",
      input: {
        expectedRevisionId: cronDetail.revision.id,
        source: { kind: "schedule", schedule: { at: backAt, kind: "at" } },
      },
      triggerId: trigger.id,
      type: "trigger.update",
    });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  expect(button(node, "Change time")).toBeDefined();
  expect(field()).toBeNull();
  await click("Change time");
  expect(field()?.value).toBe("2099-06-12T16:00");
  expect(node.textContent).not.toContain("changed elsewhere");
  expect(node.textContent).not.toContain("Cancel and reopen");

  // Part B: pre-refresh conflict when the reminder now needs script repair (script: null).
  const validDetail = unwrapRpcResult(await get({ triggerId: trigger.id }));
  overrideGet = async () => ({
    ok: true,
    data: {
      ...validDetail,
      revision: { ...validDetail.revision, script: null },
      trigger: {
        ...validDetail.trigger,
        nextFireAt: null,
        pauseReason: TRIGGER_SCRIPT_UPDATE_REASON,
        status: "paused",
      },
    },
  });
  const conflictSpy = vi.spyOn(client, "dispatch").mockRejectedValueOnce(
    new HostClientRequestError({
      code: "conflict",
      message: TRIGGER_SCRIPT_UPDATE_REASON,
      status: 409,
    }),
  );
  harness.failed.mockClear();
  await click("Save time");
  expect(conflictSpy).toHaveBeenCalledTimes(1);
  expect(field()).toBeNull();
  expect(button(node, "Change time")).toBeUndefined();
  expect(harness.failed).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(harness.failed.mock.calls)).not.toContain("Cancel and reopen");
  expect(JSON.stringify(harness.failed.mock.calls)).toContain("needs repair");
  conflictSpy.mockRestore();

  // Restoring a valid script later must NOT pop ChangeTimeForm open unprompted.
  overrideGet = null;
  await act(async () => {
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  expect(button(node, "Change time")).toBeDefined();
  expect(field()).toBeNull();

  // Part C: pre-refresh conflict when archived elsewhere closes cleanly with archive wording.
  const preArchiveResult = await get({ triggerId: trigger.id });
  await click("Change time");
  overrideGet = async () => preArchiveResult;
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "archive-elsewhere",
      status: "archived",
      triggerId: trigger.id,
      type: "trigger.status.set",
    });
  });
  overrideGet = null;
  harness.failed.mockClear();
  await click("Save time");
  expect(field()).toBeNull();
  expect(harness.failed).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(harness.failed.mock.calls)).toContain("archived");
  expect(JSON.stringify(harness.failed.mock.calls)).not.toContain("Cancel and reopen");
});

it("saves a new reminder time without resuming it", async () => {
  const { node, trigger } = await pausedAutomation("at");
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button(node, "Change time").click());
  const field = node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const time = "2099-06-12T09:30";
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, time);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(node, "Save time").click());
  await vi.waitFor(() => expect(node.contains(field)).toBe(false));
  const saved = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(saved.revision.source).toMatchObject({ schedule: { at: new Date(time).toISOString() } });
  expect.soft(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["trigger.update"]);
  expect(saved.trigger).toMatchObject({ status: "paused", nextFireAt: null });
  expect(harness.done).toHaveBeenCalledWith(expect.stringMatching(/Resume/));
  expect(button(node, "Resume").disabled).toBe(false);
  await act(async () => button(node, "Resume").click());
  await vi.waitFor(() => expect(button(node, "Pause")).toBeDefined());
  const resumed = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(resumed.trigger).toMatchObject({
    status: "active",
    nextFireAt: new Date(time).toISOString(),
  });
});

it.each(["cron", "at", "overdue"] as const)(
  "keeps the reason for a system pause visible without offering Run now (%s)",
  async (kind) => {
    const { node, trigger } = await mount(kind);
    await act(async () => {
      await schedulesClient(client).act(trigger.id, "pause");
    });
    const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
    Object.defineProperty(client, "rpc", {
      value: new Proxy(client.rpc, {
        get(target, key) {
          if (key !== "triggers.get") return Reflect.get(target, key);
          return async () => ({
            ok: true,
            data: {
              ...detail,
              trigger: { ...detail.trigger, pauseReason: "Its computer was removed." },
            },
          });
        },
      }),
    });
    await act(async () => {
      await schedulesClient(client).detail(trigger.id).refresh();
    });
    expect(node.textContent).toContain("Its computer was removed.");
    expect(button(node, "Run now")).toBeUndefined();
    const status = node.querySelector(".page__description")?.textContent;
    expect.soft(status).toContain("Paused by Opensteer");
    if (kind === "overdue") {
      expect(button(node, "Resume")).toBeUndefined();
      expect(node.querySelector(".automation-problem__body")?.textContent).toMatch(
        /Change time.*Resume/,
      );
    } else {
      expect(status).not.toContain("was due");
      expect(button(node, "Resume").disabled).toBe(false);
    }
  },
);

it.each(["at", "overdue"] as const)(
  "links to the task for script repair before changing a reminder (%s)",
  async (kind) => {
    const { node, trigger } = await mount(kind);
    const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
    Object.defineProperty(client.rpc, "triggers.get", {
      value: async () => ({
        ok: true,
        data: {
          ...detail,
          revision: { ...detail.revision, script: null },
          trigger: {
            ...detail.trigger,
            status: "paused",
            nextFireAt: null,
            pauseReason: TRIGGER_SCRIPT_UPDATE_REASON,
          },
        },
      }),
    });
    await act(async () => {
      await schedulesClient(client).detail(trigger.id).refresh();
    });
    const notice = node.querySelector(".automation-problem__body")!;
    expect(notice.textContent).toContain(TRIGGER_SCRIPT_UPDATE_REASON);
    expect
      .soft(notice.querySelector("a")?.getAttribute("href"))
      .toBe(`/tasks/${trigger.anchorThreadId}`);
    expect.soft(notice.textContent).not.toMatch(/Change time|Resume/);
    expect.soft(button(node, "Resume")).toBeUndefined();
    expect(button(node, "Change time")).toBeUndefined();
  },
);

it("lets a person pause a one-time reminder on the web", async () => {
  const { node, trigger } = await mount("at");
  const pause = button(node, "Pause");
  expect(pause).toBeDefined();
  await act(async () => pause.click());
  await vi.waitFor(() => expect(button(node, "Resume")).toBeDefined());
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(detail.trigger).toMatchObject({ status: "paused", nextFireAt: null });
});

it.each(["at", "overdue"] as const)(
  "offers Change time without a separate run for a one-time reminder (%s)",
  async (kind) => {
    const { node } = await mount(kind);
    expect(button(node, "Change time").disabled).toBe(false);
    expect.soft(button(node, "Run now")).toBeUndefined();
    await act(async () => button(node, "Pause").click());
    await vi.waitFor(() => expect(button(node, "Pause")).toBeUndefined());
    if (kind === "overdue") {
      expect(node.querySelector(".page__description")?.textContent).toContain("Paused");
      expect(node.querySelector(".automation-problem__body")?.textContent).toMatch(
        /Change time.*Resume/,
      );
    }
    expect(button(node, "Change time").disabled).toBe(false);
    expect(button(node, "Run now")).toBeUndefined();
  },
);

it("describes only automatic runs as paused when a manual run still works", async () => {
  const { node, trigger } = await pausedAutomation("cron");
  const description = node.querySelector(".page__description")?.textContent;
  await act(async () => button(node, "Run now").click());
  await vi.waitFor(() => expect(node.querySelector(".automation-run__source")).not.toBeNull());
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(detail.trigger).toMatchObject({ status: "paused", nextFireAt: null });
  expect(detail.occurrences[0]?.event.source.kind).toBe("manual");
  expect(description).toMatch(/won’t run automatically/i);
});

it("keeps the same control focused when a schedule changes state", async () => {
  const { node } = await mount();
  const pause = button(node, "Pause");
  pause.focus();
  await act(async () => pause.click());
  await vi.waitFor(() => expect(button(node, "Resume")).toBeDefined());
  expect(button(node, "Resume")).toBe(pause);
  expect(document.activeElement).toBe(pause);
  await act(async () => pause.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true })));
  expect(button(node, "Resume")).toBe(pause);
});

it("explains what Pause does to queued and running work before the click", async () => {
  const { node } = await mount();
  await act(async () => button(node, "Run now").click());
  await vi.waitFor(() => expect(node.querySelector(".automation-run__source")).not.toBeNull());
  const pause = button(node, "Pause");
  expect(pause.disabled).toBe(false);
  const notice = document.getElementById(pause.getAttribute("aria-describedby")!);
  expect(notice?.textContent).toBe(
    "Pausing stops everything it's doing now. You can still run it once yourself.",
  );
});

it("queues another manual run after the first ends with its answer still missing", async () => {
  const { node, trigger } = await mount();
  const send = client.dispatch.bind(client);
  const dispatch = vi.spyOn(client, "dispatch").mockImplementationOnce(async (command) => {
    await send(command);
    throw new Error("Lost answer");
  });
  await act(async () => button(node, "Run now").click());
  await vi.waitFor(() =>
    expect(node.querySelector(".automation-run__source")?.textContent).toBe("Manual run"),
  );
  expect(harness.done).not.toHaveBeenCalled();
  await act(async () => {
    await send({ type: "trigger.cancel", triggerId: trigger.id, idempotencyKey: "cancel" });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  await vi.waitFor(() => expect(button(node, "Run now").disabled).toBe(false));
  await act(async () => button(node, "Run now").click());
  await vi.waitFor(() => expect(harness.done).toHaveBeenCalledWith("Queued"));
  expect(dispatch.mock.calls[1]).not.toEqual(dispatch.mock.calls[0]);
  for (const [command] of dispatch.mock.calls) expect(command).not.toHaveProperty("payload");
});

it.each([
  ["pending", "Already queued"],
  ["running", "Already started"],
  ["succeeded", "Already started"],
  ["canceled", "Canceled"],
] as const)("reports the earlier run when a retry finds it %s", async (status, message) => {
  const { node, trigger } = await mount();
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  const run = detail.occurrences[0]!;
  const dispatch = vi.spyOn(client, "dispatch").mockRejectedValueOnce(new Error("Lost answer"));
  await act(async () => button(node, "Run now").click());
  await vi.waitFor(() => expect(button(node, "Run now").disabled).toBe(false));
  dispatch.mockResolvedValueOnce({
    type: "trigger.run",
    occurrence: {
      ...run,
      status,
      exitCode: status === "succeeded" ? 0 : null,
      event: { ...run.event, source: { kind: "manual" } },
      startedAt: status === "pending" || status === "canceled" ? null : run.createdAt,
      completedAt: status === "pending" || status === "running" ? null : run.createdAt,
    },
  });
  await act(async () => button(node, "Run now").click());
  await vi.waitFor(() => expect(harness.done).toHaveBeenCalledWith(message));
  expect(dispatch.mock.calls[1]).toEqual(dispatch.mock.calls[0]);
  expect(harness.done).not.toHaveBeenCalledWith("Queued");
});

it.each([
  { kind: "silent", stdout: "" },
  { kind: "direct message", stdout: JSON.stringify({ messageId: "m1", link: "Message" }) },
])("reports a successful schedule without guessing delivery ($kind)", async ({ stdout }) => {
  const { node, trigger } = await mount();
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  const run = detail.occurrences[0]!;
  expect(run.event.source.kind).toBe("schedule");
  expect(run.status).toBe("succeeded");
  Object.defineProperty(client.rpc, "triggers.get", {
    value: async () => ({
      ok: true,
      data: {
        ...detail,
        downstreamRuns: [],
        occurrences: [{ ...run, stdout, result: null }],
      },
    }),
  });
  await act(async () => {
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  expect(node.querySelector(".automation-run__output pre")?.textContent ?? "").toBe(stdout);
  expect(node.querySelector(".automation-run__outcome")?.textContent).toBe("Finished");
});

it("shows when a late run started and when it was due", async () => {
  const { node, trigger } = await mount();
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  const run = detail.occurrences[0]!;
  const now = Date.now();
  const due = new Date(now - 3_600_000).toISOString();
  const startedAt = new Date(now - 60_000).toISOString();
  const late = {
    ...run,
    createdAt: due,
    startedAt,
    completedAt: new Date(now).toISOString(),
    ranLate: true,
    event: { ...run.event, source: { kind: "schedule", scheduledFor: due } },
  };
  Object.defineProperty(client.rpc, "triggers.get", {
    value: async () => ({ ok: true, data: { ...detail, occurrences: [late] } }),
  });
  await act(async () => {
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  const row = node.querySelector(".automation-run")!;
  expect(row.querySelector("time")?.dateTime).toBe(startedAt);
  expect(row.textContent).toContain(`Due ${formatMoment(due, now, true)}`);
});

it("reports a queued run while the computer has yet to start it", async () => {
  const { node, trigger } = await mount();
  await act(async () => button(node, "Run now").click());
  await vi.waitFor(() => expect(harness.done).toHaveBeenCalled());
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(detail.occurrences[0]).toMatchObject({ status: "pending", startedAt: null });
  expect.soft(button(node, "Run now").disabled).toBe(true);
  expect.soft(harness.done).toHaveBeenCalledWith("Queued");
  expect.soft(node.querySelector(".page__description")?.textContent).toBe("Queued.");
  expect.soft(node.querySelector(".automation-run__source")?.textContent).toBe("Manual run");
  expect(node.querySelector(".automation-run__outcome")?.textContent).toBe("Queued");
});

async function openArchiveConfirmation(node: HTMLElement) {
  const action = node.querySelector<HTMLButtonElement>(
    '.automation-actions [aria-haspopup="dialog"]',
  )!;
  const rect = new DOMRect(10, 10, 80, 32);
  vi.spyOn(action, "getClientRects").mockReturnValue(Object.assign([rect], { item: () => rect }));
  await act(async () => action.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  return { action, dialog };
}

it("explains the uncertain stop of a watch before pausing or archiving it", async () => {
  const { node } = await mount("watch");
  const pause = document.getElementById(button(node, "Pause").getAttribute("aria-describedby")!);
  expect.soft(pause?.textContent).toMatch(/asks .*watch to stop/i);
  const { dialog } = await openArchiveConfirmation(node);
  expect.soft(dialog.textContent).toMatch(/asks .*watch to stop/i);
  expect.soft(dialog.textContent).toMatch(/may still be running/i);
  expect(dialog.textContent).toContain("logs");
  expect(dialog.textContent).toMatch(/removes .*from the list/i);
  expect(dialog.textContent).not.toMatch(/queued runs/i);
});

it("keeps an unknown outcome reported by the reminder distinct from losing contact", async () => {
  const { node, trigger } = await mount("overdue");
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  Object.defineProperty(client.rpc, "triggers.get", {
    value: async () => ({
      ok: true,
      data: {
        ...detail,
        occurrences: [{ ...detail.occurrences[0]!, status: "unknown", exitCode: 3, error: null }],
      },
    }),
  });
  await act(async () => {
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  expect(node.querySelector(".automation-problem__what")?.textContent).toBe(
    "It ended without saying whether its effect happened (exit 3).",
  );
  expect(node.textContent).not.toContain("lost contact");
});

it("keeps an unconfirmed watch stop visible on the archived page", async () => {
  const { node, trigger } = await mount("watch");
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  Object.defineProperty(client.rpc, "triggers.get", {
    value: async () => ({
      ok: true,
      data: {
        ...detail,
        trigger: { ...detail.trigger, status: "archived" },
        activation: { ...detail.activation, desired: "stopped", observed: "running" },
      },
    }),
  });
  await act(async () => {
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  expect(node.textContent).toContain("Archived");
  expect(node.textContent).toMatch(/may still be running/i);
  expect(node.textContent).not.toContain("Watching continuously");
});

it("explains before archiving that the script, recent runs and messages stay", async () => {
  const { node, trigger } = await mount();
  await act(async () => {
    await client.dispatch({
      type: "trigger.secrets.set",
      idempotencyKey: "before-archive",
      triggerId: trigger.id,
      set: { EXAMPLE: "placeholder" },
    });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  const before = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  const { action, dialog } = await openArchiveConfirmation(node);
  expect.soft(action.textContent?.trim()).toBe("Archive");
  expect.soft(dialog.textContent).toMatch(/removes .*from the list/i);
  expect.soft(dialog.textContent).toMatch(/script/i);
  expect.soft(dialog.textContent).toMatch(/secrets.*(stay|remain|kept)/i);
  expect.soft(dialog.textContent).toMatch(/remove .*secrets/i);
  expect.soft(dialog.textContent).toMatch(/recent runs|run history/i);
  expect.soft(dialog.textContent).toMatch(/messages|conversation/i);
  expect.soft(dialog.textContent).toMatch(/pending approval requests/i);
  expect.soft(dialog.textContent).toMatch(/queued runs/i);
  expect(dialog.textContent).toMatch(/can’t be undone|can’t undo|permanent/i);
  await act(async () => button(dialog, action.textContent!.trim()).click());
  await vi.waitFor(() => expect(harness.done).toHaveBeenCalled());
  expect.soft(harness.done).toHaveBeenCalledWith(expect.stringContaining("Archived"));
  const list = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers;
  expect(list.some(({ id }) => id === trigger.id)).toBe(false);
  await act(async () => back());
  await vi.waitFor(() => expect(node.textContent).toContain(trigger.name));
  const advanced = node.querySelector<HTMLDetailsElement>("details.automation-advanced")!;
  await act(async () => advanced.querySelector("summary")!.click());
  expect(advanced.open).toBe(true);
  expect(advanced.textContent).toContain(before.revision.script!.text);
  expect(before.occurrences.length).toBeGreaterThan(0);
  expect(node.querySelectorAll(".automation-run")).toHaveLength(before.occurrences.length);
  expect(node.textContent).not.toContain("Edit code");
  expect(node.querySelector(".page__description")?.textContent).toMatch(/archived/i);
  expect(node.querySelector("#secrets")?.textContent).toContain("EXAMPLE");
  expect(button(node, "Replace")).toBeUndefined();
  await act(async () => button(node, "Remove").click());
  await act(async () => button(node, "Confirm remove").click());
  await vi.waitFor(() =>
    expect(node.querySelector("#secrets")?.textContent).not.toContain("EXAMPLE"),
  );
});

it.each(["at", "overdue"] as const)(
  "keeps an archived reminder distinct from its successful manual run (%s)",
  async (kind) => {
    const { node, trigger } = await mount(kind);
    await act(async () => {
      await schedulesClient(client).act(trigger.id, "run");
    });
    const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
    const run = detail.occurrences[0]!;
    expect(run.event.source.kind).toBe("manual");
    if (detail.revision.source.kind !== "schedule" || detail.revision.source.schedule.kind !== "at")
      throw new Error("Expected a reminder");
    expect(Date.parse(run.createdAt) < Date.parse(detail.revision.source.schedule.at)).toBe(
      kind === "at",
    );
    Object.defineProperty(client.rpc, "triggers.get", {
      value: async () => ({
        ok: true,
        data: {
          ...detail,
          trigger: { ...detail.trigger, status: "archived", nextFireAt: null },
          occurrences: [
            {
              ...run,
              status: "succeeded",
              exitCode: 0,
              startedAt: run.createdAt,
              completedAt: run.createdAt,
            },
          ],
        },
      }),
    });
    await act(async () => {
      await schedulesClient(client).detail(trigger.id).refresh();
    });
    expect(node.querySelector(".automation-run__outcome")?.textContent).toBe("Finished");
    expect(node.querySelector(".page__description")?.textContent).toMatch(/archived/i);
  },
);

it("keeps the code editor read-only if the automation is archived while open", async () => {
  const { node, trigger } = await mount();
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull());
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "archive-while-editing",
      type: "trigger.status.set",
      triggerId: trigger.id,
      status: "archived",
    });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  expect(node.querySelector("form")).toBeNull();
  expect(node.textContent).toMatch(/archived/i);
  expect(node.querySelector(".page__description")?.textContent).toMatch(/code/i);
  expect(node.textContent).not.toMatch(/next run|deleted/i);
});

it("keeps a failed reminder on the list and explains when a scheduled run removes it", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <AutomationsPage />
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(node.textContent).toContain("Coming up"));
  expect(node.querySelector('[aria-labelledby="automations-attention"]')?.textContent).toContain(
    "renew passport",
  );
  expect(node.querySelector(".automations-group__hint")?.textContent).toMatch(
    /scheduled run succeeds/i,
  );
});

it("offers every control", async () => {
  const { node } = await mount();
  for (const label of ["Archive", "Run now", "Edit code"])
    expect(node.textContent).toContain(label);
});
it("shows live webhook address, marks legacy automations as needing an update without prefilling code, and preserves spaces in interpreter argv (AA5)", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const triggers = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers;
  const webhookTrigger = triggers.find((t) => t.source.kind === "webhook")!;
  const cronTrigger = triggers.find(
    (t) => t.source.kind === "schedule" && t.source.schedule.kind === "cron",
  )!;
  const baseRead = client.rpc["triggers.get"];
  const legacySource = "export default async function ({ opensteer }) { return opensteer; }";
  const webhookUrl = "https://home.opensteer.example/hooks/v1/whk_live_addr_123";
  Object.defineProperty(client, "rpc", {
    value: new Proxy(client.rpc, {
      get(target, key) {
        if (key !== "triggers.get") return Reflect.get(target, key);
        return async (input: { triggerId: string }) => {
          const detail = unwrapRpcResult(await baseRead(input));
          if (input.triggerId === webhookTrigger.id) {
            return {
              ok: true,
              data: {
                ...detail,
                webhook: { scope: "public" as const, url: webhookUrl },
              },
            };
          }
          if (input.triggerId === cronTrigger.id) {
            return {
              ok: true,
              data: {
                ...detail,
                revision: {
                  ...detail.revision,
                  legacySource,
                  script: null,
                },
              },
            };
          }
          return { ok: true, data: detail };
        };
      },
    }),
  });
  const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({} as never);

  // 1. Webhook detail shows live address, never "secret were shown once".
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter key="webhook" initialEntries={[`/automations/${webhookTrigger.id}`]}>
        <Routes>
          <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(node.textContent).toContain(webhookTrigger.name), {
    timeout: 2000,
  });
  expect(node.textContent).toContain(webhookUrl);
  expect(node.textContent).not.toContain("secret were shown once");

  // 2. Legacy detail says "Needs an update: ask your agent", never "Legacy program".
  await act(async () =>
    root!.render(
      <MemoryRouter key="legacy-detail" initialEntries={[`/automations/${cronTrigger.id}`]}>
        <Routes>
          <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(node.textContent).toContain(cronTrigger.name), { timeout: 2000 });
  expect(node.textContent).toContain("Needs an update: ask your agent");
  expect(node.textContent).not.toContain("Legacy program");

  // 3. Editor keeps editable script empty for legacy automation and preserves spaces in interpreter argv.
  await act(async () =>
    root!.render(
      <MemoryRouter key="legacy-edit" initialEntries={[`/automations/${cronTrigger.id}/edit`]}>
        <Routes>
          <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
          <Route path="/automations/:triggerId/edit" element={<AutomationEditorPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(node.querySelector("textarea")).not.toBeNull(), { timeout: 2000 });
  const textarea = node.querySelector("textarea")!;
  expect(textarea.value).toBe("");
  expect(node.textContent).toContain("Needs an update: ask your agent");
  expect(node.textContent).toContain(legacySource);

  const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const exeInput = node.querySelector<HTMLInputElement>(
    'input[aria-label="Interpreter executable"]',
  )!;
  expect(exeInput).not.toBeNull();
  await act(async () => setNativeValue(exeInput, "/Applications/My App/python3"));
  const addArg = button(node, "Add argument");
  expect(addArg).toBeDefined();
  await act(async () => addArg.click());
  const arg1Input = node.querySelector<HTMLInputElement>(
    'input[aria-label="Interpreter argument 1"]',
  )!;
  await act(async () => setNativeValue(arg1Input, "-u"));
  await act(async () => setNativeValue(textarea, "print('ok')"));
  await act(async () => {
    node
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalled(), { timeout: 2000 });
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "trigger.update",
      input: expect.objectContaining({
        script: {
          interpreter: ["/Applications/My App/python3", "-u"],
          text: "print('ok')",
        },
      }),
    }),
  );
});

it("shows a plain notice instead of empty output when a firing's output was pruned", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const trigger = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers.find(
    (t) => t.source.kind === "schedule" && t.source.schedule.kind === "cron",
  )!;
  const baseDetail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  const prunedDetail = {
    ...baseDetail,
    occurrences: [
      {
        ...baseDetail.occurrences[0]!,
        outputPrunedAt: "2026-11-23T00:00:00.000Z",
        result: null,
        status: "succeeded" as const,
        stderr: "",
        stdout: "",
      },
    ],
  };
  Object.defineProperty(client, "rpc", {
    value: new Proxy(client.rpc, {
      get(target, key) {
        if (key !== "triggers.get") return Reflect.get(target, key);
        return async () => ({ ok: true as const, data: prunedDetail });
      },
    }),
  });
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[`/automations/${trigger.id}`]}>
        <Routes>
          <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(
    () => expect(node.textContent).toContain("Opensteer no longer keeps this firing's output."),
    { timeout: 2000 },
  );
  expect(node.querySelector("details.automation-run__output")).toBeNull();
});

it.each(["succeeded", "unknown"] as const)(
  "keeps both task results under one scheduled run when the script outcome is %s",
  async (status) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2027, 0, 7, 8, 30) });
    onTestFinished(() => void vi.useRealTimers());
    const { node, trigger } = await mount("morning");
    const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
    const latest = detail.occurrences[0]!;
    const completed = detail.downstreamRuns[0]!;
    const previous = detail.downstreamRuns[1]!;
    const seed = createId("message");
    const waiting = {
      occurrenceId: latest.id,
      threadTitle: "Newsletter review",
      run: {
        ...completed.run,
        id: createId("run"),
        threadId: createId("thread"),
        activationInputId: seed,
        seedInputId: seed,
        status: "waiting" as const,
        completedAt: null,
      },
    };
    Object.defineProperty(client.rpc, "triggers.get", {
      value: async () => ({
        ok: true,
        data: {
          ...detail,
          occurrences: [
            { ...latest, status, exitCode: status === "unknown" ? null : 0 },
            ...detail.occurrences.slice(1),
          ],
          downstreamRuns: [completed, waiting, previous],
        },
      }),
    });
    await act(async () => schedulesClient(client).detail(trigger.id).refresh());
    const rows = node.querySelectorAll(".automation-run");
    expect(rows).toHaveLength(detail.occurrences.length);
    const row = rows[0]!;
    expect(row.querySelectorAll("time")).toHaveLength(1);
    expect(row.querySelectorAll(".automation-run__output")).toHaveLength(1);
    if (status === "unknown") expect(row.textContent).toContain("Outcome unknown");
    expect.soft(row.textContent).toContain(`Opensteer replied in ${completed.threadTitle}`);
    expect.soft(row.textContent).toContain("Waiting in Newsletter review");
    expect([...row.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(
      [completed, waiting].map(({ run }) => conversationPath(run.threadId, run.seedInputId)),
    );
    expect(rows[1]!.querySelector("a")?.getAttribute("href")).toBe(
      conversationPath(previous.run.threadId, previous.run.seedInputId),
    );
  },
);

it.each([
  { tasks: 6, truncated: true },
  { tasks: 4, truncated: false },
])(
  "flags missing task results only when Home reports truncation ($tasks tasks per run)",
  async ({ tasks, truncated }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2027, 0, 7, 8, 30) });
    onTestFinished(() => void vi.useRealTimers());
    const { node, trigger } = await mount("morning");
    const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
    const first = detail.occurrences[0]!;
    const template = detail.downstreamRuns[0]!.run;
    const targets = Array.from({ length: tasks }, () => createId("thread"));
    const occurrences = Array.from({ length: 25 }, (_, index) => {
      const id = createId("triggerOccurrence");
      const time = Date.now() - (index + 1) * 15 * 60_000;
      const at = new Date(time).toISOString();
      return {
        ...first,
        id,
        commandId: createId("command"),
        createdAt: at,
        startedAt: at,
        completedAt: new Date(time + 4000).toISOString(),
        event: {
          ...first.event,
          id,
          receivedAt: at,
          source: { kind: "schedule", scheduledFor: at },
        },
      };
    });
    // Both replies contain 100 results. With six tasks the limit cuts through the 17th run.
    const downstreamRuns = occurrences
      .flatMap(({ id, createdAt }) => {
        const causalChainId = createId("causalChain");
        return targets.map((threadId, index) => {
          const seedInputId = createId("message");
          const time = Date.parse(createdAt);
          return {
            occurrenceId: id,
            threadTitle: `Task ${index + 1}`,
            run: {
              ...template,
              id: createId("run"),
              threadId,
              causalChainId,
              activationInputId: seedInputId,
              seedInputId,
              createdAt: new Date(time + 5000 - index).toISOString(),
              startedAt: new Date(time + 6000).toISOString(),
              completedAt: new Date(time + 20_000).toISOString(),
            },
          };
        });
      })
      .slice(0, 100);
    Object.defineProperty(client.rpc, "triggers.get", {
      value: async () => ({
        ok: true,
        data: { ...detail, occurrences, downstreamRuns, downstreamRunsTruncated: truncated },
      }),
    });
    await act(async () => schedulesClient(client).detail(trigger.id).refresh());
    const history = node.querySelector('section[aria-labelledby="automation-runs"]')!;
    expect(history.querySelectorAll(".automation-run")).toHaveLength(25);
    expect(history.querySelectorAll("a")).toHaveLength(100);
    expect(history.textContent?.includes("Some task results aren’t listed.")).toBe(truncated);
  },
);

it("puts recent runs before secrets and links each answer to its task", async () => {
  const { node, trigger } = await mount("morning");
  const detail = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  const headings = [...node.querySelectorAll("#automation-runs, #automation-secrets")];
  const headingIds = headings.map((heading) => heading.id);
  expect.soft(headingIds).toEqual(["automation-runs", "automation-secrets"]);
  const links = [...node.querySelectorAll(".automation-run a")];
  expect(links.length).toBeGreaterThan(0);
  expect(links.map((link) => link.textContent?.trim())).toEqual(
    detail.downstreamRuns.map(() => "Open task"),
  );
  expect(links.map((link) => link.getAttribute("href"))).toEqual(
    detail.downstreamRuns.map(({ run }) => conversationPath(run.threadId, run.seedInputId)),
  );
});

it("lists secret names and lets the person add, replace, and remove secrets with honest copy", async () => {
  const { node } = await mount();
  expect(node.textContent).toContain("Secrets");
  expect(node.textContent).toContain("can read them there");
  expect(node.textContent).toContain("prints a secret");
  expect(node.textContent?.toLowerCase()).not.toContain("agent cannot see");

  // Add a secret
  await act(async () => button(node, "Add").click());
  const nameInput = node.querySelector<HTMLInputElement>('input[name="secret-name"]')!;
  const valueInput = node.querySelector<HTMLInputElement>('input[name="secret-value"]')!;
  expect(nameInput).not.toBeNull();
  expect(valueInput.type).toBe("password");
  const setInput = (el: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  await act(async () => {
    setInput(nameInput, "API_TOKEN");
    setInput(valueInput, "secret-value-1");
  });
  await act(async () => button(node, "Save").click());
  await vi.waitFor(() => expect(node.textContent).toContain("API_TOKEN"), { timeout: 2000 });
  expect(node.textContent).not.toContain("secret-value-1");

  // Add mode warns when entering a name that already exists (S7).
  await act(async () => button(node, "Add").click());
  const dupNameInput = node.querySelector<HTMLInputElement>('input[name="secret-name"]')!;
  await act(async () => {
    setInput(dupNameInput, "API_TOKEN");
  });
  expect(node.textContent).toContain("replaces");
  await act(async () => button(node, "Cancel").click());

  // Replace the secret
  await act(async () => button(node, "Replace").click());
  const replaceInput = node.querySelector<HTMLInputElement>('input[name="secret-value"]')!;
  expect(replaceInput.type).toBe("password");
  await act(async () => {
    setInput(replaceInput, "secret-value-2");
  });
  await act(async () => button(node, "Save").click());
  await vi.waitFor(() => expect(node.querySelector('input[name="secret-value"]')).toBeNull(), {
    timeout: 2000,
  });
  expect(node.textContent).toContain("API_TOKEN");
  expect(node.textContent).not.toContain("secret-value-2");

  // Remove requires confirmation before deleting (S7).
  await act(async () => button(node, "Remove").click());
  expect(node.textContent).toContain("API_TOKEN");
  expect(node.textContent).toContain("Confirm remove");
  await act(async () => button(node, "Confirm remove").click());
  await vi.waitFor(() => expect(node.textContent).not.toContain("API_TOKEN"), { timeout: 2000 });
});

it("shows an explicit recovery state with confirmation when secrets can no longer be read (R6)", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const trigger = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers.find(
    (t) => t.source.kind === "schedule" && t.source.schedule.kind === "cron",
  )!;
  const baseRead = client.rpc["triggers.get"];
  const baseDispatch = client.dispatch.bind(client);
  let unreadable = true;
  Object.defineProperty(client, "rpc", {
    value: new Proxy(client.rpc, {
      get(target, key) {
        if (key !== "triggers.get") return Reflect.get(target, key);
        return async (input: { triggerId: string }) => {
          const res = unwrapRpcResult(await baseRead(input));
          return {
            ok: true as const,
            data: {
              ...res,
              secretNames: unreadable ? [] : res.secretNames,
              secretsUnreadable: unreadable,
            },
          };
        };
      },
    }),
  });
  const dispatchSpy = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
    if (command.type === "trigger.secrets.set" && command.clearAll) {
      unreadable = false;
    }
    return baseDispatch(command);
  });

  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[`/automations/${trigger.id}`]}>
        <Routes>
          <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(
    () => expect(node.textContent).toContain("These secrets can no longer be read."),
    {
      timeout: 2000,
    },
  );
  expect(button(node, "Add")).toBeUndefined();
  expect(button(node, "Clear all secrets")).toBeDefined();
  await act(async () => button(node, "Clear all secrets").click());
  expect(button(node, "Confirm clear all")).toBeDefined();
  await act(async () => button(node, "Confirm clear all").click());
  await vi.waitFor(() => expect(node.textContent).toContain("No secrets yet."), { timeout: 2000 });
  expect(dispatchSpy).toHaveBeenCalledWith(
    expect.objectContaining({ type: "trigger.secrets.set", triggerId: trigger.id, clearAll: true }),
  );
});

it("keeps typed script and warns when the automation changes while editing", async () => {
  const { node, trigger } = await mount("cron");
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  const textarea = await vi.waitFor(() => {
    const found = node.querySelector("textarea");
    if (!found) throw new Error("The script field never opened");
    return found;
  });
  await act(async () => {
    const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
    set!.call(textarea, "console.log('written by hand');");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const before = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "rename-while-editing",
      input: { expectedRevisionId: before.revision.id, name: "Renamed elsewhere" },
      triggerId: trigger.id,
      type: "trigger.update",
    });
  });

  await vi.waitFor(() => expect(node.textContent).toContain("Renamed elsewhere"));
  expect(node.querySelector("textarea")!.value).toBe("console.log('written by hand');");
  expect(node.textContent).toContain(
    "This automation was changed since you began. Copy your code, then open it again to save.",
  );

  // Archiving the automation still closes the editor even while dirty.
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "archive-while-editing",
      status: "archived",
      triggerId: trigger.id,
      type: "trigger.status.set",
    });
  });
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  expect(node.textContent).toContain("You can’t edit the code of an archived automation.");
});

it("follows newer revisions while untouched and clears the held version after saving", async () => {
  const { node, trigger } = await mount("cron");
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull());

  const first = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "rename-untouched",
      input: { expectedRevisionId: first.revision.id, name: "Updated untouched" },
      triggerId: trigger.id,
      type: "trigger.update",
    });
  });
  await vi.waitFor(() =>
    expect(node.querySelector<HTMLInputElement>("input[maxlength]")!.value).toBe(
      "Updated untouched",
    ),
  );
  expect(node.textContent).not.toContain("This automation was changed since you began.");

  // Saving while Settings keeps the editor open forgets the held version instead of warning.
  const textarea = node.querySelector("textarea")!;
  await act(async () => {
    const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
    set!.call(textarea, "console.log('saved');");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => openSettings(true));
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(async () => {
    const saved = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
    expect(saved.revision.script?.text).toBe("console.log('saved');");
  });
  await act(async () => undefined);
  expect(node.textContent).not.toContain("This automation was changed since you began.");
});

it("keeps a moved next run when saving only a name change in the code editor", async () => {
  const { node, trigger } = await mount("cron");
  const movedAt = "2099-06-12T09:30:00.000Z";
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "move-next-run",
      nextFireAt: movedAt,
      triggerId: trigger.id,
      type: "trigger.reschedule",
    });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  const nameField = await vi.waitFor(() => {
    const found = node.querySelector<HTMLInputElement>("input[maxlength]");
    if (!found) throw new Error("The editor never opened");
    return found;
  });
  await act(async () => {
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
    set!.call(nameField, "Renamed repeating automation");
    nameField.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  const saved = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(saved.trigger.name).toBe("Renamed repeating automation");
  expect(saved.trigger.nextFireAt).toBe(movedAt);
});

it("keeps a reminder’s seconds when renamed and still saves schedule edits", async () => {
  const { node, trigger } = await mount("at");
  const exactAt = "2099-06-12T09:30:45.000Z";
  const before = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "set-reminder-seconds",
      input: {
        expectedRevisionId: before.revision.id,
        source: { kind: "schedule", schedule: { at: exactAt, kind: "at" } },
      },
      triggerId: trigger.id,
      type: "trigger.update",
    });
    await schedulesClient(client).detail(trigger.id).refresh();
  });
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  const nameField = await vi.waitFor(() => {
    const found = node.querySelector<HTMLInputElement>("input[maxlength]");
    if (!found) throw new Error("The editor never opened");
    return found;
  });
  await act(async () => {
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
    set!.call(nameField, "Renamed one-time reminder");
    nameField.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  const renamed = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(renamed.trigger.name).toBe("Renamed one-time reminder");
  expect(renamed.revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: exactAt, kind: "at" },
  });

  // Changing the time field in the editor still sends the updated schedule.
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  const timeField = await vi.waitFor(() => {
    const found = node.querySelector<HTMLInputElement>('input[type="datetime-local"]');
    if (!found) throw new Error("The time field never opened");
    return found;
  });
  const newTime = "2099-06-13T10:15";
  await act(async () => {
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
    set!.call(timeField, newTime);
    timeField.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  const rescheduled = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  expect(rescheduled.revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: new Date(newTime).toISOString(), kind: "at" },
  });
});
