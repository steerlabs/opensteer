// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { mutateBrowserMessageRecord } from "../host/message-outbox-records.js";
import { composerDraftKey, composerDrafts, homeDraftId } from "./composer-drafts.js";
import { PopUpProvider } from "./pop-up.js";
import { useStartTaskFor } from "./start-task-draft.js";
import { useWorkspaceNavigation } from "./workspace/navigation.js";
import { useOptionalWorkspace, WorkspaceProvider } from "./workspace/workspace-context.js";

vi.mock("../host/message-outbox-records.js", { spy: true });
const write = vi.mocked(mutateBrowserMessageRecord);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: MockHostClient;
afterEach(async () => {
  act(() => root.unmount());
  host.dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  await composerDrafts.clearAll();
  write.mockClear();
  vi.restoreAllMocks();
});

const prompt = "Version 2 of my app didn't publish. Fix the app and publish a new version.";
async function mount(workspace: boolean) {
  host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  const { deploymentId, user } = host.getSnapshot();
  const scope = { deploymentId: deploymentId!, userId: user!.id };
  const key = (draftId: string) => composerDraftKey(scope, { kind: "task", draftId });
  const dispatch = vi.spyOn(host, "dispatch");
  let location: ReturnType<typeof useLocation>;
  let navigate: ReturnType<typeof useNavigate>;
  let current: ReturnType<typeof useOptionalWorkspace>;
  let fix: (text: string) => void;
  let show: (open: boolean) => void;
  let change: (app: { id: string; version: number }) => void;
  function Share({ id, version }: { id: string; version: number }) {
    fix = useStartTaskFor(host, id, version);
    return null;
  }
  function Panel() {
    const [open, setOpen] = useState(true);
    const [app, setApp] = useState({ id: "garden", version: 2 });
    show = setOpen;
    change = setApp;
    location = useLocation();
    navigate = useNavigate();
    current = useOptionalWorkspace();
    return open ? <Share {...app} /> : null;
  }
  function Workspace() {
    const nav = useWorkspaceNavigation(scope);
    return (
      <WorkspaceProvider nav={nav} openDrawer={() => {}}>
        <Panel />
      </WorkspaceProvider>
    );
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <MemoryRouter initialEntries={[workspace ? "/?panel=browser" : "/apps"]}>
        <PopUpProvider>{workspace ? <Workspace /> : <Panel />}</PopUpProvider>
      </MemoryRouter>,
    ),
  );
  write.mockClear();
  return {
    key,
    dispatch,
    location: () => location,
    dock: () => current!.dock,
    rows: () => composerDrafts.index(scope).tasks,
    choose: () =>
      act(async () => {
        await navigate("/tasks/other");
      }),
    reopen: () => {
      act(() => show(false));
      act(() => show(true));
    },
    change: (id: string, version: number) => act(() => change({ id, version })),
    press: () => fix(prompt),
    fix: () =>
      act(async () => {
        fix(prompt);
        const result = write.mock.results.at(-1);
        if (result?.type === "return") await result.value.catch(() => {});
      }),
  };
}

it.each([true, false])("opens Fix in its own saved draft (workspace %s)", async (workspace) => {
  const app = await mount(workspace);
  const home = app.key(homeDraftId);
  expect(
    await composerDrafts.update(home, {
      text: "Unsent notes",
      files: [{ name: "notes.txt", mediaType: "text/plain", part: null, sizeBytes: 5 }],
      quote: { attribution: "Notes", excerpt: "Keep this", messageId: "original" },
    }),
  ).toBe(true);
  const original = localStorage.getItem(home);
  await app.fix();
  expect(localStorage.getItem(home)).toBe(original);
  const { pathname, search } = app.location();
  expect(pathname).toBe("/");
  const params = new URLSearchParams(search);
  expect(params.has("panel")).toBe(workspace);
  const id = params.get("draft");
  expect(id).toBeTruthy();
  expect(composerDrafts.durableDraft(app.key(id!))).toMatchObject({
    text: prompt,
    files: [],
    quote: null,
  });
  expect(app.dispatch).not.toHaveBeenCalled();
});

it("brings back a hidden conversation when Home is already beside the app", async () => {
  const app = await mount(true);
  act(() => app.dock().close());
  expect(app.dock().open).toBe(false);
  await app.fix();
  expect(app.dock().open).toBe(true);
  expect(app.rows()).toHaveLength(1);
});

it("ignores a second press during a save", async () => {
  const app = await mount(true);
  await act(async () => {
    app.press();
    app.press();
    await Promise.all(write.mock.results.map((result) => result.value));
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(app.rows()).toHaveLength(1);
});

it("leaves a later task choice in front when a slow save finishes", async () => {
  const app = await mount(true);
  const saved = Promise.withResolvers<void>();
  write.mockImplementationOnce(async (_, edit) => {
    await saved.promise;
    edit(null);
    return true;
  });
  app.press();
  await app.choose();
  await act(async () => {
    saved.resolve();
    await write.mock.results[0]!.value;
  });
  expect(app.location().pathname).toBe("/tasks/other");
  expect(app.rows()).toHaveLength(1);
});

it.each(["before", "storage full", "after"])(
  "opens just one repair on retry (%s)",
  async (mode) => {
    const app = await mount(false);
    if (mode === "storage full") {
      vi.stubGlobal("localStorage", {
        length: 0,
        getItem: () => null,
        setItem: () => {
          throw new Error("Full");
        },
      });
    } else {
      write.mockImplementationOnce(async (_, edit) => {
        if (mode === "after") edit(null);
        throw new Error("Aborted");
      });
    }
    await app.fix();
    vi.unstubAllGlobals();
    expect(app.location().pathname).toBe("/apps");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("save");
    await app.fix();
    expect(app.rows()).toHaveLength(1);
    const id = new URLSearchParams(app.location().search).get("draft");
    expect(id).toBe(app.rows()[0]!.draftId);
    expect(composerDrafts.durableDraft(app.key(id!))?.text).toBe(prompt);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(app.dispatch).not.toHaveBeenCalled();
  },
);

it("keeps edits made to a repair that reached storage before an abort", async () => {
  const app = await mount(true);
  write.mockImplementationOnce(async (_, edit) => {
    edit(null);
    throw new Error("Aborted");
  });
  await app.fix();
  const first = app.key(app.rows()[0]!.draftId);
  expect(await composerDrafts.update(first, { text: "My revised request" })).toBe(true);
  await app.fix();
  expect(app.rows()).toHaveLength(2);
  expect(composerDrafts.durableDraft(first)?.text).toBe("My revised request");
  const id = new URLSearchParams(app.location().search).get("draft");
  expect(composerDrafts.durableDraft(app.key(id!))?.text).toBe(prompt);
});

it("keeps one repair when a save finishes between two Fix presses", async () => {
  const app = await mount(true);
  await app.fix();
  const first = app.location();
  await app.fix();
  expect(write).toHaveBeenCalledTimes(1);
  expect(app.rows()).toHaveLength(1);
  expect(app.location().key).toBe(first.key);
});

it("finds the pending repair when Share closes and reopens before either write", async () => {
  const app = await mount(true);
  const ready = Promise.withResolvers<void>();
  const delayed: typeof mutateBrowserMessageRecord = async (_, edit) => {
    await ready.promise;
    edit(null);
    return true;
  };
  write.mockImplementationOnce(delayed).mockImplementationOnce(delayed);
  app.press();
  app.reopen();
  app.press();
  await act(async () => {
    ready.resolve();
    await Promise.all(write.mock.results.map((result) => result.value));
  });
  expect(app.rows()).toHaveLength(1);
  expect(new URLSearchParams(app.location().search).get("draft")).toBe(app.rows()[0]!.draftId);
});

it("reuses an untouched repair after a late abort and reopening Share", async () => {
  const app = await mount(true);
  write.mockImplementationOnce(async (_, edit) => {
    edit(null);
    throw new Error("Aborted");
  });
  await app.fix();
  const first = app.rows()[0]!.draftId;
  app.reopen();
  await app.fix();
  expect(app.rows()).toHaveLength(1);
  expect(new URLSearchParams(app.location().search).get("draft")).toBe(first);
});

it("distinguishes identical requests by app and version and leaves attachments behind", async () => {
  const app = await mount(true);
  await app.fix();
  const first = app.key(app.rows()[0]!.draftId);
  app.change("trees", 2);
  await app.fix();
  app.change("garden", 3);
  await app.fix();
  expect(app.rows()).toHaveLength(3);
  await composerDrafts.update(first, {
    files: [{ name: "notes.txt", mediaType: "text/plain", part: null, sizeBytes: 5 }],
  });
  const held = localStorage.getItem(first);
  app.change("garden", 2);
  await app.fix();
  expect(app.rows()).toHaveLength(4);
  expect(localStorage.getItem(first)).toBe(held);
  const id = new URLSearchParams(app.location().search).get("draft");
  expect(composerDrafts.durableDraft(app.key(id!))?.files).toEqual([]);
});
