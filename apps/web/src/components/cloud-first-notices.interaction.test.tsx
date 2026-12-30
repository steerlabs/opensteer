// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import { includedAiModel, includedAiProvider, ModelSelectionSchema } from "@opensteer/core";
import { cloudFirstMinutes } from "@opensteer/client/computers";
import type { ThreadSummary } from "@opensteer/client/host";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { CloudFirstNotices } from "./cloud-first-notices.js";
import { ComposerNoticeArea } from "./composer-notices.js";
import { setupPath } from "./workspace/navigation.js";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

/** The cards over a task's message box, on a Cloud Computer with nothing else joined to it. */
async function show(thread: Partial<ThreadSummary>, phone = false) {
  const client = new MockHostClient();
  const base = client.getSnapshot();
  const main = base.environments.find(({ kind }) => kind === "main")!;
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
    environments: [{ ...main, managedWorkspace: true }],
    identityConfig: { ...base.identityConfig!, homeKind: "cloud-computer" },
    machines: base.machines.filter(({ kind }) => kind === "home"),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  ends.push(() => {
    act(() => root.unmount());
    container.remove();
    client.dispose();
  });
  await act(async () =>
    root.render(
      <MemoryRouter>
        <Routes>
          <Route
            element={
              <ComposerNoticeArea>
                <CloudFirstNotices
                  canRespond
                  hostClient={client}
                  live
                  phone={phone}
                  placements={[]}
                  returnFocusTo={createRef()}
                  thread={{ ...base.threads[0]!, environmentId: main.id, ...thread }}
                />
              </ComposerNoticeArea>
            }
            path="/"
          />
          <Route element="Which AI" path={setupPath} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  return container;
}

const running = { pendingRequests: 0, status: "running" } as const;
const press = (container: HTMLElement, name: string) =>
  act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === name)!
      .click(),
  );

it("explains when to check a running task on the phone and laptop until dismissed", async () => {
  localStorage.clear();
  expect((await show({ ...running, pendingRequests: 1 }, true)).textContent).toBe("");
  const phone = await show(running, true);
  expect(phone.textContent).toContain("You can lock your phone now.");
  expect(phone.textContent).toContain(
    "It goes on until it's done or needs an answer from you. A closed page can't call you, so look in again.",
  );
  expect(phone.textContent).not.toContain("laptop");
  const container = await show(running);
  expect(container.textContent).toContain("You can shut your laptop now.");
  expect(container.textContent).toContain(
    "It goes on until it's done or needs an answer from you. A closed page can't call you, so look in again.",
  );
  // A closed page tells nobody of a question. The Mac app does, so it says nothing of it.
  Object.assign(window, { opensteerDesktop: {} });
  const inApp = (await show(running)).textContent;
  Reflect.deleteProperty(window, "opensteerDesktop");
  expect(inApp).toContain(cloudFirstMinutes.leaveDetail);
  expect(inApp).not.toContain(cloudFirstMinutes.leaveQuestion);
  await press(phone, "Close");
  expect(phone.textContent).toBe("");
  expect(container.textContent).toBe("");
  expect((await show(running, true)).textContent).toBe("");
  expect((await show(running)).textContent).toBe("");
});

it("offers the person's own AI after the included AI finishes a task, and opens the choice", async () => {
  const container = await show({
    latestRunCompletedAt: "2026-12-07T11:00:00.000Z",
    latestRunStatus: "completed",
    modelSelection: ModelSelectionSchema.parse({
      modelId: includedAiModel,
      options: {},
      providerId: includedAiProvider,
    }),
    status: "idle",
  });
  expect(container.textContent).toContain(cloudFirstMinutes.ownAi);
  expect(container.textContent).toContain(
    "The included one did this task. Yours can take on more.",
  );
  await press(container, cloudFirstMinutes.ownAiAction);
  expect(container.textContent).toBe("Which AI");
});
