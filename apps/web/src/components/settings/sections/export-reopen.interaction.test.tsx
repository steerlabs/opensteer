// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ExportEverything } from "./export.js";

type Archive = { blob: Blob; filename: string };
const client = () => ({ exportEverything: vi.fn<() => Promise<Archive>>() });
const shell = { hostClient: client() };
vi.mock("../../app-shell.js", () => ({ useShell: () => shell }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function startExport() {
  const first = client();
  const pending = Promise.withResolvers<Archive>();
  first.exportEverything.mockReturnValueOnce(pending.promise);
  const link = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const show = async (hostClient = first) => {
    shell.hostClient = hostClient;
    await act(async () => root.render(<ExportEverything />));
  };
  const reopen = async () => {
    await act(async () => root.render(null));
    await show();
  };
  const button = () => node.querySelector("button")!;
  const click = async () => act(async () => button().click());
  await show();
  await click();
  expect(button().disabled).toBe(true);
  expect(button().textContent).toBe("Preparing…");
  return { first, pending, link, node, show, reopen, button, click, root };
}

const archive = { blob: new Blob(["sample"]), filename: "sample.tar.gz" };
const failure = "Couldn’t download everything. Try again in a moment.";

it("keeps Preparing… disabled when Settings reopens and hands off exactly once", async () => {
  const { first, pending, link, reopen, button, click, root } = await startExport();
  try {
    await reopen();
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe("Preparing…");
    await click();
    expect(first.exportEverything).toHaveBeenCalledOnce();
    expect(link).not.toHaveBeenCalled();
    await act(async () => pending.resolve(archive));
    expect(link).toHaveBeenCalledOnce();
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe("Download");
  } finally {
    act(() => root.unmount());
  }
});

it("shows a failure after reopening and clears it on retry", async () => {
  const { first, pending, link, node, reopen, button, click, root } = await startExport();
  try {
    await reopen();
    await act(async () => pending.reject(new Error("503")));
    expect(node.textContent).toContain(failure);
    expect(button().disabled).toBe(false);
    expect(link).not.toHaveBeenCalled();
    first.exportEverything.mockResolvedValueOnce(archive);
    await click();
    expect(node.textContent).not.toContain(failure);
    expect(first.exportEverything).toHaveBeenCalledTimes(2);
    expect(link).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("keeps another client's download independent of a pending export and its failure", async () => {
  const { first, pending, link, node, show, button, click, root } = await startExport();
  try {
    const other = client();
    other.exportEverything.mockResolvedValueOnce(archive);
    await show(other);
    expect(button().disabled).toBe(false);
    await click();
    expect(other.exportEverything).toHaveBeenCalledOnce();
    await show(first);
    expect(button().disabled).toBe(true);
    await act(async () => pending.reject(new Error("503")));
    expect(node.textContent).toContain(failure);
    await show(other);
    expect(node.textContent).not.toContain(failure);
    expect(button().textContent).toBe("Download");
    expect(link).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});
