// @vitest-environment happy-dom
import { placeOf, type RunEntry } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, TabSchema } from "@opensteer/core";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { AgentTranscript } from "./agent-activity.js";
import { composerDrafts } from "./composer-drafts.js";
import { PopUpProvider } from "./pop-up.js";
import { NotificationsRow } from "./settings/sections/general.js";
import { useComposerContext, type ComposerContext } from "./workspace/composer-context.js";
import { ChooseWindowAgain } from "./workspace/owner-view.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let client: MockHostClient;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(screen: ReactElement) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <PopUpProvider>{screen}</PopUpProvider>
      </MemoryRouter>,
    ),
  );
}
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(({ textContent }) => textContent?.trim() === label);
const press = (label: string) =>
  act(async () => {
    const found = button(label);
    if (!found) throw new Error(`No ${label} in ${document.body.textContent}`);
    found.click();
  });
const popUp = () => document.querySelector(".pop-up--failed")?.textContent ?? null;

it("says when the window chosen again can't open, or the windows can't be read", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  const windows = vi
    .spyOn(client, "listComputerAppWindows")
    .mockResolvedValue([{ windowId: "7", title: "Notes" }] as never);
  vi.spyOn(client, "openTab").mockRejectedValue(new Error("window gone"));
  const onChosen = vi.fn();
  await show(
    <ChooseWindowAgain
      app={{ displayName: "Safari" } as never}
      hostClient={client}
      machineId={createId("runner")}
      onChosen={onChosen}
    />,
  );
  await press("Choose the window again");
  await press("Notes");
  expect(onChosen).not.toHaveBeenCalled();
  expect(popUp()).toContain("Couldn't confirm this window opened.");

  windows.mockRejectedValue(new Error("unreachable"));
  await press("Choose the window again");
  expect(document.body.textContent).not.toContain("has no open window");
  expect(document.body.textContent).toContain("Couldn't load its windows");
});

it("says nothing, and asks for no second try, when only showing the opened window fails", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  vi.spyOn(client, "listComputerAppWindows").mockResolvedValue([
    { windowId: "7", title: "Notes" },
  ] as never);
  vi.spyOn(client, "openTab").mockResolvedValue({ tabId: "tab" } as never);
  const onChosen = vi.fn(() => {
    throw new Error("no place");
  });
  await show(
    <ChooseWindowAgain
      app={{ displayName: "Safari" } as never}
      hostClient={client}
      machineId={createId("runner")}
      onChosen={onChosen}
    />,
  );
  await press("Choose the window again");
  await press("Notes");
  expect(onChosen).toHaveBeenCalledOnce();
  expect(popUp()).toBeNull();
});

it("takes back that a summary didn't stop when Stop is pressed again", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  const stop = vi.spyOn(client, "stopRun").mockRejectedValueOnce(new Error("lost"));
  const run = {
    compaction: { reason: "idle", status: "running" },
    createdAt: "2026-08-16T10:00:00.000Z",
    error: null,
    id: "run:a",
    kind: "run",
    replyMessageId: null,
    runId: "run-a",
    status: "running",
  } as unknown as RunEntry;
  await show(
    <AgentTranscript attachmentReader={client} entries={[run]} threadId={createId("thread")} />,
  );
  const alert = () => document.querySelector(".turn-compaction [role=alert]")?.textContent ?? null;
  await press("Stop");
  expect(alert()).toBe("Couldn't confirm this summary stopped.");
  const again = Promise.withResolvers<never>();
  stop.mockReturnValueOnce(again.promise);
  await press("Stop");
  expect(alert()).toBeNull();
  await act(async () => again.reject(new Error("lost again")));
  expect(alert()).toBe("Couldn't confirm this summary stopped.");
});

it("can ask for notifications again after asking failed", async () => {
  const requestPermission = vi.fn(async () => "granted");
  requestPermission.mockRejectedValueOnce(new Error("not allowed"));
  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  await show(<NotificationsRow />);
  await press("Turn on");
  expect(document.body.textContent).toContain("Couldn’t ask to turn on notifications.");
  await press("Turn on");
  expect(document.body.textContent).not.toContain("Couldn’t ask");
  expect(document.body.textContent).toContain("On");
});

it.each([
  ["can't be reached", () => Promise.reject(new Error("no storage"))],
  ["is being changed elsewhere", () => Promise.resolve(null)],
])("says that a picked place wasn't added when the draft %s", async (_why, reserve) => {
  client = new MockHostClient({ latencyMs: 0 });
  vi.spyOn(composerDrafts, "reserveEdit").mockImplementation(reserve as never);
  let context!: ComposerContext;
  function Probe() {
    context = useComposerContext({ auto: false, draftKey: "draft", hostClient: client });
    return <p>{context.error ?? `${context.chips.length} places`}</p>;
  }
  await show(<Probe />);
  const at = "2026-01-01T00:00:00.000Z";
  const phone = placeOf(
    TabSchema.parse({
      tabId: "tab:phone",
      kind: "phone",
      title: "Phone",
      computer: { computerId: createId("device"), name: "Phone" },
      groupId: null,
      state: "open",
      openedBy: "person",
      usedBy: [],
      createdAt: at,
      updatedAt: at,
    }),
    [],
  );
  await act(async () => context.add(phone));
  await vi.waitFor(() => expect(context.chips).toHaveLength(0));
  expect(document.body.textContent).toContain("Couldn’t add this. Try again.");
});
