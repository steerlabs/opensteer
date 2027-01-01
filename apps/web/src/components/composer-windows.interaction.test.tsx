// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { composerDraftKey, composerDrafts, createComposerDraftStore } from "./composer-drafts.js";
import { composerField, composerText, rewrite } from "./composer-editor.test-support.js";
import { Composer } from "./composer.js";
import { loadTheRest } from "./later.js";

beforeAll(loadTheRest);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each(["unchanged", "revised", "cleared"])(
  "warns on reopening an unsaved reply when the draft in another tab is %s",
  async (status) => {
    const node = document.body.appendChild(document.createElement("div"));
    root = createRoot(node);
    const send = vi.fn(async () => undefined);
    const key = composerDraftKey(
      { deploymentId: "home", userId: "owner" },
      { kind: "thread", threadId: crypto.randomUUID() },
    );
    const open = (id: string) => {
      act(() =>
        root.render(<Composer key={id} draftKey={id} onSend={send} placeholder="Reply…" />),
      );
      return composerField(node);
    };
    const write = async (field: HTMLElement, text: string) => {
      rewrite(field, text);
      await act(async () => {
        // Let the composer queue its save, then read behind it in the same database.
        await Promise.resolve();
        await composerDrafts.transaction((store) => store.read(key));
      });
    };
    const notice = () => node.querySelector('[data-about="unsaved"]')?.textContent ?? "";
    const storage = localStorage;
    const other = createComposerDraftStore(() => storage);
    other.update(key, { text: "Meet Monday" });
    const field = open(key);
    expect(notice()).toBe("");

    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem() {
        throw new DOMException("Full", "QuotaExceededError");
      },
    });
    await write(field, "Meet Wednesday");
    vi.unstubAllGlobals();
    expect(notice()).toContain("until this window closes");
    expect(other.read(key)?.text).toBe("Meet Monday");
    open("another-task");
    expect(notice()).toBe("");
    if (status !== "unchanged") {
      expect(other.update(key, { text: status === "revised" ? "Meet Friday" : "" })).toBe(true);
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key }));
      });
    }
    const before = other.read(key);

    const reopened = open(key);
    expect(composerText(reopened)).toBe("Meet Wednesday");
    expect(notice()).toContain(
      status === "unchanged" ? "until this window closes" : "The saved draft changed",
    );
    await write(reopened, "Meet Wednesday afternoon");
    if (status === "unchanged") {
      expect(other.read(key)?.text).toBe("Meet Wednesday afternoon");
      expect(notice()).toBe("");
    } else {
      expect(other.read(key)).toEqual(before);
      expect(notice()).toContain("Copy your edits before leaving");
    }
    expect(send).not.toHaveBeenCalled();
  },
);
