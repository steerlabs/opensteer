// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppUiAction } from "@opensteer/shared/appSdk";
import { newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";
import { useAppUiActionHandler } from "./app-ui-actions.js";

const nav = vi.hoisted(() => ({
  dispatch: vi.fn(),
  isFocused: vi.fn(() => true),
}));

const draftStore = vi.hoisted(() => ({
  readDraft: vi.fn(() => null as { text: string } | null),
  writeDraft: vi.fn(async () => undefined),
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => nav,
}));

vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ drafts: draftStore }),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  nav.dispatch.mockReset();
  nav.isFocused.mockReturnValue(true);
  draftStore.readDraft.mockReset();
  draftStore.readDraft.mockReturnValue(null);
  draftStore.writeDraft.mockReset();
  draftStore.writeDraft.mockResolvedValue(undefined);
});

function mountHandler() {
  let handler: ((action: AppUiAction) => void) | null = null;
  const hostClient = {
    getSnapshot: () => ({
      user: { id: "usr_00000000-0000-4000-8000-000000000001" },
      tabs: { rows: new Map() },
      waitingRequests: [],
    }),
    openTab: vi.fn(),
  };
  function Harness() {
    handler = useAppUiActionHandler("dep_1", hostClient as never);
    return null;
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness />);
  });
  return handler!;
}

describe("useAppUiActionHandler", () => {
  it("maps navigate({ path: '/' }) to Home", () => {
    const handle = mountHandler();
    handle({ action: "navigate", target: { path: "/" } });
    expect(nav.dispatch).toHaveBeenCalledWith({
      type: "NAVIGATE",
      payload: {
        name: "Home",
        params: { deploymentId: "dep_1", compose: undefined, folder: undefined },
      },
    });
  });

  it("routes new-task drafts to Home with compose bypass and normalized folder", () => {
    const handle = mountHandler();
    handle({
      action: "draft-message",
      text: "Prepare Q2 taxes",
      folder: "taxes//q2/",
    });
    expect(draftStore.writeDraft).toHaveBeenCalledWith(
      "dep_1",
      "usr_00000000-0000-4000-8000-000000000001",
      newTaskDraftKey(homeDraftId),
      "Prepare Q2 taxes",
    );
    expect(nav.dispatch).toHaveBeenCalledWith({
      type: "NAVIGATE",
      payload: {
        name: "Home",
        params: { deploymentId: "dep_1", compose: true, folder: "taxes/q2" },
      },
    });
  });

  it("routes folder-only drafts to Home without writing empty draft text", () => {
    const handle = mountHandler();
    handle({
      action: "draft-message",
      text: "",
      folder: "projects/alpha",
    });
    expect(draftStore.writeDraft).not.toHaveBeenCalled();
    expect(nav.dispatch).toHaveBeenCalledWith({
      type: "NAVIGATE",
      payload: {
        name: "Home",
        params: { deploymentId: "dep_1", compose: true, folder: "projects/alpha" },
      },
    });
  });

  it("routes existing-task drafts to Thread", () => {
    const handle = mountHandler();
    handle({
      action: "draft-message",
      taskId: "thr_00000000-0000-4000-8000-000000000001",
      text: "Follow up",
    });
    expect(nav.dispatch).toHaveBeenCalledWith({
      type: "NAVIGATE",
      payload: {
        name: "Thread",
        params: {
          deploymentId: "dep_1",
          threadId: "thr_00000000-0000-4000-8000-000000000001",
        },
      },
    });
  });
});
