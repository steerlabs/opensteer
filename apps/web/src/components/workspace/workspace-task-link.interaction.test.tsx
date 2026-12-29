// @vitest-environment happy-dom
import { act } from "react";
import { expect, it } from "vitest";

import { rememberedPlace, rememberedTalk, rememberPlace } from "./navigation.js";
import {
  client,
  element,
  goTo,
  history,
  mount,
  pageTab,
  tabSearch,
} from "./workspace.interaction.test-support.js";

async function openWithSavedTab(width: number, entry: (task: string) => string) {
  let task = "";
  let arrive!: () => boolean;
  await mount(
    (source) => {
      task = "/tasks/" + source.mockLongThread(3);
      const snapshot = source.getSnapshot();
      rememberPlace(
        { deploymentId: snapshot.deploymentId, userId: snapshot.user!.id },
        pageTab(source).destination,
      );
      // On a cold open the connection can be ready before the Home lists its tabs.
      const store = snapshot.tabs as unknown as {
        readonly rows: ReadonlyMap<string, unknown>;
        readonly layout: unknown;
        clear(): void;
        replaceCurrent(bootstrap: unknown): boolean;
      };
      const listed = { tabs: [...store.rows.values()], layout: store.layout, complete: true };
      store.clear();
      arrive = () => store.replaceCurrent(listed);
      return entry(task);
    },
    { width },
  );
  expect(client.getSnapshot().tabs.complete).toBe(false);
  return {
    task,
    async listTabs() {
      await act(async () => {
        arrive();
      });
      expect(client.getSnapshot().tabs.complete).toBe(true);
    },
  };
}

it("keeps a linked phone conversation visible when the saved tab arrives", async () => {
  const { task, listTabs } = await openWithSavedTab(390, (path) => path);
  const body = element(".thread__body");
  expect(body.textContent).not.toBe("");
  expect(history.at(-1)).toMatchObject({ path: task, search: "" });
  await listTabs();
  expect(element(".thread__body")).toBe(body);
  expect(element(".thread").className).not.toContain("thread--sheet-closed");
  expect(history.at(-1)).toMatchObject({ path: task, search: "" });
  const snapshot = client.getSnapshot();
  const scope = { deploymentId: snapshot.deploymentId, userId: snapshot.user!.id };
  expect(rememberedPlace(scope)).toEqual(pageTab().destination);
  expect(rememberedTalk(scope)).toBe(false);
});

it("still opens the saved tab on phone Home", async () => {
  const { listTabs } = await openWithSavedTab(390, () => "/");
  await listTabs();
  expect(history.at(-1)).toMatchObject({ path: "/", search: tabSearch(pageTab()) });
});

it("still opens the saved tab alongside a linked desktop conversation", async () => {
  const { task, listTabs } = await openWithSavedTab(1440, (path) => path);
  await listTabs();
  expect(history.at(-1)).toMatchObject({ path: task, search: tabSearch(pageTab()) });
  expect(element(".thread").className).not.toContain("thread--sheet-closed");
});

it("honors an explicit New tab panel on a phone task link", async () => {
  const { task, listTabs } = await openWithSavedTab(390, (path) => path + "?panel=browser");
  await listTabs();
  expect(history.at(-1)).toMatchObject({ path: task, search: "?panel=browser" });
  expect(element(".workspace").className).toContain("workspace--phone-stage");
});

it("restores beside a task reached from Home before the tabs arrive", async () => {
  const { task, listTabs } = await openWithSavedTab(390, () => "/");
  await act(async () => goTo!(task));
  await listTabs();
  expect(history.at(-1)).toMatchObject({ path: task, search: tabSearch(pageTab()) });
});
