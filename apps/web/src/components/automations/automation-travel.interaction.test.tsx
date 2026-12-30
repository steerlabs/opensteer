// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { schedulesClient, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { AutomationDetailPage } from "./automation-detail.js";
import { AutomationEditorPage } from "./automation-editor.js";

const harness = vi.hoisted(() => ({
  client: null as unknown as HostClient,
  done: vi.fn(),
  failed: vi.fn(),
}));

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
const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  client?.dispose();
  harness.done.mockClear();
  harness.failed.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (visibilityDescriptor) {
    Object.defineProperty(document, "visibilityState", visibilityDescriptor);
  } else {
    delete (document as { visibilityState?: string }).visibilityState;
  }
  document.body.replaceChildren();
});

const LA = "America/Los_Angeles";
const NY = "America/New_York";

function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function wakeAfterFlight(toZone: string) {
  vi.stubEnv("TZ", toZone);
  await act(async () => {
    setVisibility("hidden");
  });
  await act(async () => {
    setVisibility("visible");
  });
}

function button(node: HTMLElement, name: string) {
  return [...node.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
}

async function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function mountReminder(options: {
  at: string;
  paused?: boolean;
  route?: "detail" | "edit";
  zone: string;
}) {
  vi.stubEnv("TZ", options.zone);
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const trigger = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers.find(
    (t) => t.source.kind === "schedule" && t.source.schedule.kind === "at" && t.nextFireAt !== null,
  )!;
  const initial = unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  await client.dispatch({
    idempotencyKey: `seed-at:${options.at}`,
    input: {
      expectedRevisionId: initial.revision.id,
      source: { kind: "schedule", schedule: { at: options.at, kind: "at" } },
    },
    triggerId: trigger.id,
    type: "trigger.update",
  });
  if (options.paused) {
    await schedulesClient(client).act(trigger.id, "pause");
  }
  await schedulesClient(client).detail(trigger.id).refresh();

  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const path =
    options.route === "edit" ? `/automations/${trigger.id}/edit` : `/automations/${trigger.id}`;
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/automations" element={<h1>Automations</h1>} />
          <Route path="/automations/:triggerId" element={<AutomationDetailPage />} />
          <Route path="/automations/:triggerId/edit" element={<AutomationEditorPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  if (options.route === "edit") {
    await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull(), { timeout: 2000 });
  } else {
    await vi.waitFor(() => expect(node.textContent).toContain(trigger.name), { timeout: 2000 });
  }
  const read = async () =>
    unwrapRpcResult(await client.rpc["triggers.get"]({ triggerId: trigger.id }));
  return { node, read, trigger };
}

it.each([
  {
    from: LA,
    fromLabel: "Pacific Time",
    fromWall: "2099-01-12T08:00",
    to: NY,
    toLabel: "Eastern Time",
    toWall: "2099-01-12T11:00",
  },
  {
    from: NY,
    fromLabel: "Eastern Time",
    fromWall: "2099-01-12T11:00",
    to: LA,
    toLabel: "Pacific Time",
    toWall: "2099-01-12T08:00",
  },
])(
  "Change time updates an untouched field and preserves seconds across $from → $to",
  async ({ from, fromLabel, fromWall, to, toLabel, toWall }) => {
    const due = "2099-01-12T16:00:45.000Z";
    const { node, read } = await mountReminder({ at: due, zone: from });
    await act(async () => button(node, "Change time")!.click());
    const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    expect(field().value).toBe(fromWall);
    expect(node.querySelector(".automation-time")?.textContent).toContain(fromLabel);

    // Wake after landing: untouched input re-formats to arrival wall clock and zone.
    await wakeAfterFlight(to);
    expect(field().value).toBe(toWall);
    expect(node.querySelector(".automation-time")?.textContent).toContain(toLabel);

    await act(async () => button(node, "Save time")!.click());
    await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
    expect((await read()).revision.source).toMatchObject({
      kind: "schedule",
      schedule: { at: due, kind: "at" },
    });

    // Also verify saving untouched immediately after landing (before any re-render).
    vi.stubEnv("TZ", from);
    await act(async () => button(node, "Change time")!.click());
    expect(field().value).toBe(fromWall);
    vi.stubEnv("TZ", to);
    await act(async () => button(node, "Save time")!.click());
    await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
    expect((await read()).revision.source).toMatchObject({
      kind: "schedule",
      schedule: { at: due, kind: "at" },
    });
  },
);

it("Change time blocks silent westward shift on a typed time and offers convert or keep", async () => {
  const due = "2099-01-12T14:00:00.000Z";
  const { node, read } = await mountReminder({ at: due, zone: NY });
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;

  await act(async () => button(node, "Change time")!.click());
  await setInputValue(field(), "2099-01-12T10:00"); // 10:00 AM Eastern = 15:00Z
  vi.stubEnv("TZ", LA);

  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button(node, "Save time")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  expect(field().value).toBe("2099-01-12T10:00");
  expect(node.querySelector(".automation-time")?.textContent).toContain("Eastern Time");
  expect(node.querySelector(".automation-time")?.textContent).toContain("Pacific Time");

  // Path 1: convert typed Eastern time to Pacific Time (07:00 = 15:00Z).
  await act(async () => button(node, "Convert to Pacific Time")!.click());
  expect(field().value).toBe("2099-01-12T07:00");
  await act(async () => button(node, "Save time")!.click());
  await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T15:00:00.000Z", kind: "at" },
  });

  // Path 2: explicitly keep typed digits as arrival zone.
  vi.stubEnv("TZ", NY);
  await act(async () => button(node, "Change time")!.click());
  await setInputValue(field(), "2099-01-12T11:30");
  vi.stubEnv("TZ", LA);
  dispatch.mockClear();
  await act(async () => button(node, "Save time")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => button(node, "Keep as Pacific Time")!.click());
  expect(field().value).toBe("2099-01-12T11:30");
  await act(async () => button(node, "Save time")!.click());
  await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T19:30:00.000Z", kind: "at" },
  });
});

it("Change time catches eastward zone change before the past check and still rejects genuinely past times", async () => {
  let fakeNow = Date.parse("2027-01-12T15:00:00.000Z"); // 07:00 LA
  vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

  const due = "2027-01-12T18:00:00.000Z"; // 10:00 LA
  const { node, read } = await mountReminder({ at: due, zone: LA });
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;

  await act(async () => button(node, "Change time")!.click());
  await setInputValue(field(), "2027-01-12T13:00"); // 13:00 LA = 21:00Z (future)

  // Fly east to NY; arrive at 14:30 NY (19:30Z). 13:00 NY would falsely look past!
  vi.stubEnv("TZ", NY);
  fakeNow = Date.parse("2027-01-12T19:30:00.000Z");
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button(node, "Save time")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  expect(node.querySelector(".automation-time")?.textContent).not.toContain(
    "Choose a time that hasn’t passed yet.",
  );
  expect(node.querySelector(".automation-time")?.textContent).toContain("Pacific Time");
  expect(node.querySelector(".automation-time")?.textContent).toContain("Eastern Time");

  // Converting 13:00 LA -> 16:00 NY (21:00Z > 19:30Z) saves cleanly.
  await act(async () => button(node, "Convert to Eastern Time")!.click());
  expect(field().value).toBe("2027-01-12T16:00");
  await act(async () => button(node, "Save time")!.click());
  await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2027-01-12T21:00:00.000Z", kind: "at" },
  });

  // A time that is genuinely past even in its typed zone is still rejected after conversion.
  vi.stubEnv("TZ", LA);
  fakeNow = Date.parse("2027-01-12T15:00:00.000Z");
  await act(async () => button(node, "Change time")!.click());
  await setInputValue(field(), "2027-01-12T10:00"); // 18:00Z
  vi.stubEnv("TZ", NY);
  fakeNow = Date.parse("2027-01-12T19:30:00.000Z");
  dispatch.mockClear();
  await act(async () => button(node, "Save time")!.click());
  await act(async () => button(node, "Convert to Eastern Time")!.click());
  expect(field().value).toBe("2027-01-12T13:00");
  await act(async () => button(node, "Save time")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  expect(node.querySelector(".automation-time")?.textContent).toContain(
    "Choose a time that hasn’t passed yet.",
  );

  // Untouched reminder with :45 seconds at :20 of the same minute is still in the future.
  await act(async () => button(node, "Cancel")!.click());
  const exactSec = "2027-01-12T21:00:45.000Z";
  const latest = await read();
  await act(async () => {
    await client.dispatch({
      idempotencyKey: "seed-same-minute-seconds",
      input: {
        expectedRevisionId: latest.revision.id,
        source: { kind: "schedule", schedule: { at: exactSec, kind: "at" } },
      },
      triggerId: latest.trigger.id,
      type: "trigger.update",
    });
    await schedulesClient(client).detail(latest.trigger.id).refresh();
  });
  fakeNow = Date.parse("2027-01-12T21:00:20.000Z");
  await act(async () => button(node, "Change time")!.click());
  dispatch.mockClear();
  await act(async () => button(node, "Save time")!.click());
  await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: exactSec, kind: "at" },
  });
});

it("Change time prevents a silent jump when nudging an unrefreshed paused reminder after landing", async () => {
  const due = "2099-01-12T14:00:00.000Z"; // 09:00 NY
  const { node, read } = await mountReminder({ at: due, paused: true, zone: NY });
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;

  await act(async () => button(node, "Change time")!.click());
  expect(field().value).toBe("2099-01-12T09:00");

  // Land in LA without re-rendering first, then nudge displayed 09:00 -> 09:15.
  vi.stubEnv("TZ", LA);
  await setInputValue(field(), "2099-01-12T09:15");
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button(node, "Save time")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  expect(node.querySelector(".automation-time")?.textContent).toContain("Eastern Time");
  expect(node.querySelector(".automation-time")?.textContent).toContain("Pacific Time");

  await act(async () => button(node, "Convert to Pacific Time")!.click());
  expect(field().value).toBe("2099-01-12T06:15");
  await act(async () => button(node, "Save time")!.click());
  await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
  const saved = await read();
  expect(saved.revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T14:15:00.000Z", kind: "at" },
  });
  expect(saved.trigger.status).toBe("paused");
});

it("Editor preserves untouched schedule, seconds, and paused state on name/script edits across a flight", async () => {
  const due = "2099-01-12T14:00:45.000Z"; // 09:00:45 NY / 06:00:45 LA
  const { node, read, trigger } = await mountReminder({
    at: due,
    paused: true,
    route: "edit",
    zone: NY,
  });
  const timeField = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const nameField = () => node.querySelector<HTMLInputElement>("input[maxlength]")!;
  const scriptField = () => node.querySelector<HTMLTextAreaElement>("textarea")!;

  expect(timeField().value).toBe("2099-01-12T09:00");
  expect(node.querySelector("form")?.textContent).toContain("Eastern Time");

  // Wake in LA: untouched time field re-formats and visible zone updates.
  await wakeAfterFlight(LA);
  expect(timeField().value).toBe("2099-01-12T06:00");
  expect(node.querySelector("form")?.textContent).toContain("Pacific Time");

  // Edit only Name and Script, then save.
  await setInputValue(nameField(), "Renamed after flight");
  await setInputValue(scriptField(), "console.log('after flight');");
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());

  expect(dispatch).toHaveBeenCalledTimes(1);
  const sent = dispatch.mock.calls[0]![0] as { input?: { source?: unknown } };
  expect(sent.input?.source).toBeUndefined();
  const saved = await read();
  expect(saved.trigger.name).toBe("Renamed after flight");
  expect(saved.trigger.status).toBe("paused");
  expect(saved.revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: due, kind: "at" },
  });

  // Also verify name-only edit WITHOUT any re-render after landing (LA -> NY).
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull());
  expect(timeField().value).toBe("2099-01-12T06:00");
  vi.stubEnv("TZ", NY);
  await setInputValue(nameField(), "Renamed without redraw");
  dispatch.mockClear();
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  const secondSent = dispatch.mock.calls[0]![0] as { input?: { source?: unknown } };
  expect(secondSent.input?.source).toBeUndefined();
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: due, kind: "at" },
  });
});

it("Editor guards dirty or unrefreshed time edits across both flights with convert and reset paths", async () => {
  const due = "2099-01-12T14:00:45.000Z"; // 09:00:45 NY
  const { node, read, trigger } = await mountReminder({ at: due, route: "edit", zone: NY });
  const timeField = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const nameField = () => node.querySelector<HTMLInputElement>("input[maxlength]")!;

  // 1. Dirty time typed in NY, saved after landing in LA -> blocked until converted.
  await setInputValue(timeField(), "2099-01-12T10:00"); // 15:00Z
  vi.stubEnv("TZ", LA);
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => node.querySelector("form")!.requestSubmit());
  expect(dispatch).not.toHaveBeenCalled();
  expect(node.querySelector("form")?.textContent).toContain("Eastern Time");
  expect(node.querySelector("form")?.textContent).toContain("Pacific Time");

  await act(async () => button(node, "Convert to Pacific Time")!.click());
  expect(timeField().value).toBe("2099-01-12T07:00");
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T15:00:00.000Z", kind: "at" },
  });

  // 2. Dirty time typed in LA, flown east to NY, then Reset time preserves saved schedule on name edit.
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull());
  expect(timeField().value).toBe("2099-01-12T07:00");
  await setInputValue(timeField(), "2099-01-12T08:00");
  await setInputValue(nameField(), "Kept original time");
  vi.stubEnv("TZ", NY);
  dispatch.mockClear();
  await act(async () => node.querySelector("form")!.requestSubmit());
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => button(node, "Reset time")!.click());
  expect(timeField().value).toBe("2099-01-12T10:00");
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  const kept = await read();
  expect(kept.trigger.name).toBe("Kept original time");
  expect(kept.revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T15:00:00.000Z", kind: "at" },
  });

  // 3. Untouched nudge before re-render (NY -> LA) blocks silent +3h15m jump.
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull());
  expect(timeField().value).toBe("2099-01-12T10:00");
  vi.stubEnv("TZ", LA);
  await setInputValue(timeField(), "2099-01-12T10:15");
  dispatch.mockClear();
  await act(async () => node.querySelector("form")!.requestSubmit());
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => button(node, "Convert to Pacific Time")!.click());
  expect(timeField().value).toBe("2099-01-12T07:15");
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T15:15:00.000Z", kind: "at" },
  });
});

it("keeps the departure zone across multiple input events before redraw and after a mismatch banner", async () => {
  const due = "2099-01-12T14:00:00.000Z"; // 06:00 LA
  const { node, read, trigger } = await mountReminder({ at: due, zone: LA });
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;

  // ChangeTimeForm: two input events in NY before redraw keep LA until explicit Convert.
  await act(async () => button(node, "Change time")!.click());
  expect(field().value).toBe("2099-01-12T06:00");
  vi.stubEnv("TZ", NY);
  await setInputValue(field(), "2099-01-12T07:00");
  await setInputValue(field(), "2099-01-12T07:30");

  const dispatch = vi.spyOn(client, "dispatch");
  expect(node.querySelector(".automation-time")?.textContent).toContain("Pacific Time");
  expect(node.querySelector(".automation-time")?.textContent).toContain("Eastern Time");
  await act(async () => button(node, "Save time")!.click());
  expect(dispatch).not.toHaveBeenCalled();

  await act(async () => button(node, "Convert to Eastern Time")!.click());
  expect(field().value).toBe("2099-01-12T10:30");
  await act(async () => button(node, "Save time")!.click());
  await vi.waitFor(() => expect(node.querySelector(".automation-time")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T15:30:00.000Z", kind: "at" },
  });

  // EditorForm: multiple input events before redraw and after mismatch banner stay guarded.
  vi.stubEnv("TZ", LA);
  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull());
  expect(field().value).toBe("2099-01-12T07:30");

  vi.stubEnv("TZ", NY);
  await setInputValue(field(), "2099-01-12T08:00");
  await setInputValue(field(), "2099-01-12T08:45");
  await setInputValue(field(), "2099-01-12T08:50");
  dispatch.mockClear();
  expect(node.querySelector("form")?.textContent).toContain("Pacific Time");
  expect(node.querySelector("form")?.textContent).toContain("Eastern Time");
  await act(async () => node.querySelector("form")!.requestSubmit());
  expect(dispatch).not.toHaveBeenCalled();

  await act(async () => button(node, "Convert to Eastern Time")!.click());
  expect(field().value).toBe("2099-01-12T11:50");
  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { at: "2099-01-12T16:50:00.000Z", kind: "at" },
  });
});

it("Editor pins the displayed time zone when switching Once to Repeating before a flight", async () => {
  const due = "2099-01-12T14:00:00.000Z";
  const { node, read } = await mountReminder({ at: due, route: "edit", zone: LA });
  const scheduleSelect = () =>
    [...node.querySelectorAll("label")]
      .find((label) => label.textContent?.startsWith("Schedule"))!
      .querySelector("select")!;
  const zoneInput = () =>
    [...node.querySelectorAll("label")]
      .find((label) => label.textContent?.startsWith("Time zone"))!
      .querySelector("input")!;

  // Switch Once -> Repeating in LA (do not edit Time zone field).
  await act(async () => {
    scheduleSelect().value = "cron";
    scheduleSelect().dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(zoneInput().value).toBe(LA);

  // Fly to NY and wake up: displayed Time zone must remain LA and save LA.
  await wakeAfterFlight(NY);
  expect(zoneInput().value).toBe(LA);
  expect(node.querySelector("form")?.textContent).toContain("(Pacific Time)");

  await act(async () => node.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(node.querySelector("form")).toBeNull());
  expect((await read()).revision.source).toMatchObject({
    kind: "schedule",
    schedule: { kind: "cron", timezone: LA },
  });
});

it("rejects a non-existent DST spring-forward local time instead of shifting it by an hour", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-03-10T12:00:00.000Z"));
  const due = "2027-03-15T14:00:00.000Z";
  const { node, trigger } = await mountReminder({ at: due, zone: NY });
  const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const dispatch = vi.spyOn(client, "dispatch");

  // 2027-03-14 02:30 does not exist in America/New_York (spring-forward gap).
  await act(async () => button(node, "Change time")!.click());
  await setInputValue(field(), "2027-03-14T02:30");
  await act(async () => button(node, "Save time")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  expect(node.querySelector(".automation-time")?.textContent).toContain("Choose a date and time.");

  await act(async () =>
    node.querySelector<HTMLAnchorElement>(`a[href="/automations/${trigger.id}/edit"]`)!.click(),
  );
  await vi.waitFor(() => expect(node.querySelector("form")).not.toBeNull());
  await setInputValue(field(), "2027-03-14T02:30");
  await act(async () => node.querySelector("form")!.requestSubmit());
  expect(dispatch).not.toHaveBeenCalled();
  expect(node.querySelector("form")?.textContent).toContain("Choose a date and time.");
});

it.each(["detail", "edit"] as const)(
  "%s saves the second 01:30 in New York after conversion from Los Angeles",
  async (route) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-11-06T14:00:00.000Z"));
    const { node, read } = await mountReminder({
      at: "2027-11-09T12:00:00.000Z",
      route,
      zone: LA,
    });
    if (route === "detail") await act(async () => button(node, "Change time")!.click());
    const field = () => node.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    const submit = () => act(async () => field().form!.requestSubmit());
    await setInputValue(field(), "2027-11-06T23:30");
    vi.stubEnv("TZ", NY);
    const dispatch = vi.spyOn(client, "dispatch");
    await submit();
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => button(node, "Convert to Eastern Time")!.click());
    expect(field().value).toBe("2027-11-07T01:30");
    await submit();
    await vi.waitFor(() => expect(field()).toBeNull());
    expect((await read()).revision.source).toMatchObject({
      kind: "schedule",
      schedule: { at: "2027-11-07T06:30:00.000Z", kind: "at" },
    });
  },
);
