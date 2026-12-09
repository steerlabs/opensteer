// @vitest-environment happy-dom
import { mockMainComputerStatus } from "@opensteer/client/mock";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackupsAndExport } from "./backups.js";

const shell = vi.hoisted(() => ({
  hostClient: {
    dispatch: vi.fn(async () => ({ status: "done" })),
    exportEverything: vi.fn(async () => ({
      blob: new Blob(["opensteer"], { type: "application/gzip" }),
      filename: "opensteer-2026-12-07.tar.gz",
    })) as (() => Promise<{ blob: Blob; filename: string }>) | undefined,
  },
  snapshot: { mainComputer: undefined as unknown },
}));
vi.mock("../../app-shell.js", () => ({ useShell: () => shell }));
vi.mock("../../use-action.js", () => ({
  act: async (_client: unknown, _words: unknown, run: () => Promise<unknown>) => run(),
  failureWords: () => "It didn’t finish.",
}));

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
  await act(async () => root!.render(<BackupsAndExport />));
  return node;
}

const button = (node: HTMLElement, label: string) =>
  [...node.querySelectorAll("button")].find((item) => item.textContent === label);

describe("Backups and Export in Settings › Account", () => {
  it("says when Opensteer was backed up, and Back up now runs a backup", async () => {
    shell.snapshot.mainComputer = mockMainComputerStatus("ok");
    const node = await render();
    expect(node.textContent).toContain(
      "Backed up 2 hours ago to Opensteer. Encrypted. Kept so you can restore on a new computer.",
    );
    await act(async () => button(node, "Back up now")!.click());
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "backup.run" }),
    );
  });

  it("says Backing up… and waits while a backup runs", async () => {
    shell.snapshot.mainComputer = mockMainComputerStatus("backing-up");
    const node = await render();
    expect(button(node, "Backing up…")?.disabled).toBe(true);
  });

  it("downloads everything in the person's Opensteer as one file", async () => {
    shell.snapshot.mainComputer = undefined;
    const clicked: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this.download);
    });
    try {
      const node = await render();
      expect(node.textContent).toContain("Download everything in your Opensteer");
      expect(node.textContent).not.toContain("Back up now");
      await act(async () => button(node, "Download")!.click());
      expect(shell.hostClient.exportEverything).toHaveBeenCalledOnce();
      expect(clicked).toEqual(["opensteer-2026-12-07.tar.gz"]);
    } finally {
      click.mockRestore();
    }
  });

  it("says plainly when the download didn't come", async () => {
    shell.snapshot.mainComputer = undefined;
    vi.mocked(shell.hostClient.exportEverything!).mockRejectedValueOnce(new Error("503"));
    const node = await render();
    await act(async () => button(node, "Download")!.click());
    expect(node.textContent).toContain("Couldn’t download everything. Try again in a moment.");
  });
});
