// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { unsupportedHostFeature } from "@opensteer/protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { ShellContext } from "../app-shell.js";
import { KeptServices } from "./kept-services.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.dispose();
  host = undefined;
  refusal = undefined;
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const environmentId = createId("environment");
const site = {
  environmentId,
  runnerId: null,
  name: "site-http.service",
  threadId: createId("thread"),
  label: "python3 in ~/site, port 4100",
  title: "Build my site",
};
const bot = { ...site, name: "run-u7.service", label: "node in ~/bot", title: null };

/** What the Home answers instead of its list, for as long as this is set. */
let refusal: { code: string; message: string; retryable: boolean } | undefined;

async function show(keptServices: (typeof site | typeof bot)[]) {
  host = new MockHostClient({ latencyMs: 0, keptServices });
  const list = host.rpc["machines.services.list"];
  Object.defineProperty(host.rpc, "machines.services.list", {
    configurable: true,
    value: async (input: Record<string, never>) =>
      refusal ? { ok: false, error: refusal } : list(input),
  });
  const snapshot = host.getSnapshot();
  const shell = { hostClient: host, snapshot } as unknown as NonNullable<
    React.ContextType<typeof ShellContext>
  >;
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShellContext value={shell}>
          <KeptServices />
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  return container;
}
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent) === label,
  )!;

it("names what tasks keep running in one place, and stops one after asking", async () => {
  const page = await show([site, bot]);
  await vi.waitFor(() => expect(page.textContent).toContain("Kept running"));
  const rows = () => [...page.querySelectorAll("li")].map(({ textContent }) => textContent);
  expect(rows()).toEqual([
    "site-http: python3 in ~/site, port 4100From Build my siteStop",
    "node in ~/botFrom a deleted taskStop",
  ]);
  expect(page.querySelector("a")?.getAttribute("href")).toBe(`/tasks/${site.threadId}`);
  const dispatch = vi.spyOn(host!, "dispatch");
  await act(async () => button("Stop site-http: python3 in ~/site, port 4100").click());
  expect(document.body.textContent).toContain("ends. Its files stay.");
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => button("Stop").click());
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "machine.service.stop",
      environmentId,
      threadId: site.threadId,
      name: "site-http.service",
    }),
  );
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  expect(document.body.textContent).not.toContain("Its files stay.");
});

it("says nothing where no task keeps anything running", async () => {
  const page = await show([]);
  await act(async () => void (await host!.rpc["machines.services.list"]({})));
  expect(page.textContent).toBe("");
});

it("says that the list could not be read, and reads it again", async () => {
  refusal = { code: "internal", message: "It failed.", retryable: false };
  const page = await show([site]);
  await vi.waitFor(() => expect(page.textContent).toContain("Couldn't load what keeps running."));
  expect(page.querySelector("h2")?.textContent).toBe("Kept running");
  refusal = undefined;
  await act(async () => button("Try again").click());
  await vi.waitFor(() => expect(page.querySelectorAll("li")).toHaveLength(1));
  expect(page.textContent).not.toContain("Couldn't load");
});

it("says nothing where an older Home has no such list", async () => {
  refusal = unsupportedHostFeature;
  const page = await show([site]);
  await act(async () => void (await host!.rpc["machines.services.list"]({})));
  expect(page.textContent).toBe("");
});

it("stops only the one asked for where another task's has the same name", async () => {
  const twin = { ...site, threadId: createId("thread"), title: "Another site" };
  const page = await show([site, twin]);
  const rows = () => [...page.querySelectorAll("li a")].map(({ textContent }) => textContent);
  await vi.waitFor(() => expect(rows()).toEqual(["Build my site", "Another site"]));
  await act(async () => button("Stop site-http: python3 in ~/site, port 4100").click());
  await act(async () => button("Stop").click());
  await vi.waitFor(() => expect(rows()).toEqual(["Another site"]));
});
