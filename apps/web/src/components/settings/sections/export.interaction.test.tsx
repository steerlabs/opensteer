// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportEverything } from "./export.js";

const shell = vi.hoisted(() => ({
  hostClient: {
    exportEverything: vi.fn(async () => ({
      blob: new Blob(["opensteer"], { type: "application/gzip" }),
      filename: "opensteer-2026-12-07.tar.gz",
    })) as (() => Promise<{ blob: Blob; filename: string }>) | undefined,
  },
}));
vi.mock("../../app-shell.js", () => ({ useShell: () => shell }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

async function render() {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root!.render(<ExportEverything />));
  return node;
}

const button = (node: HTMLElement, label: string) =>
  [...node.querySelectorAll("button")].find((item) => item.textContent === label);

describe("Export in Settings › Account", () => {
  it("explains how to keep unsent drafts and downloads a single file", async () => {
    const clicked: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this.download);
    });
    try {
      const node = await render();
      expect(node.textContent).toContain(
        "Download your tasks and your Agent home folder. Files you keep outside that folder and unsent drafts aren’t included. Save those files separately and copy drafts from each device. Keep the download private. Don’t share it.",
      );
      // Export is the one copy a person keeps: nothing offers a backup.
      expect(node.textContent).not.toMatch(/back(ed)? ?up/iu);
      await act(async () => button(node, "Download")!.click());
      expect(shell.hostClient.exportEverything).toHaveBeenCalledOnce();
      expect(clicked).toEqual(["opensteer-2026-12-07.tar.gz"]);
    } finally {
      click.mockRestore();
    }
  });

  it("says plainly when the download didn't come", async () => {
    vi.mocked(shell.hostClient.exportEverything!).mockRejectedValueOnce(new Error("503"));
    const node = await render();
    await act(async () => button(node, "Download")!.click());
    expect(node.textContent).toContain("Couldn’t download everything. Try again in a moment.");
  });
});
