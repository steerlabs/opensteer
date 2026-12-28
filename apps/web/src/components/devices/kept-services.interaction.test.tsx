// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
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

async function show(keptServices: (typeof site | typeof bot)[]) {
  host = new MockHostClient({ latencyMs: 0, keptServices });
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
