// @vitest-environment happy-dom
import {
  EnvironmentIdSchema,
  ExecutionSelectionSchema,
  HarnessInstanceIdSchema,
} from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { composerField } from "../composer-editor.test-support.js";
import {
  click,
  client,
  element,
  mount,
  settle,
  until,
  write,
} from "../workspace/workspace.interaction.test-support.js";

it("picks a second computer in the real new-task composer, sends thread.create to it, and restores it from executionPreferences.history", async () => {
  await mount("/");
  const macBookEnv = client
    .getSnapshot()
    .environments.find((env) => env.name === "Alex's MacBook Pro")!;
  const createThreadSpy = vi.spyOn(client, "createThread");

  const computerButton = await until("computer picker never appeared", () =>
    element<HTMLButtonElement>('button[aria-label^="Computer:"]'),
  );
  expect(computerButton.textContent).toContain("Mac mini");

  await click(computerButton);
  const laptopRow = await until("Alex's MacBook Pro row never appeared", () => {
    const row = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
      (candidate) => candidate.textContent?.includes("Alex's MacBook Pro"),
    );
    if (!row) throw new Error("Missing MacBook Pro row");
    return row;
  });
  await click(laptopRow);

  await until("computer picker never switched to Alex's MacBook Pro", () => {
    const trigger = element<HTMLButtonElement>('button[aria-label^="Computer:"]');
    if (!trigger.textContent?.includes("Alex's MacBook Pro")) {
      throw new Error(`Still showing ${trigger.textContent ?? ""}`);
    }
    return trigger;
  });

  const field = await until("composer field never appeared", () => composerField(document.body));
  await write(field, "Run tests on my laptop");
  const sendButton = await until("Start task button never appeared", () =>
    element<HTMLButtonElement>('button[aria-label="Start task"]'),
  );
  await click(sendButton);
  await settle();

  await until("createThread was never called", () => {
    expect(createThreadSpy).toHaveBeenCalledTimes(1);
  });
  expect(createThreadSpy).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: macBookEnv.id }),
    expect.anything(),
  );

  const title = await until("the new task never opened", () =>
    element(".conv-header:not(.conv-header--area) .conv-header__menu"),
  );
  const footer = element(".composer__footer");
  expect(footer.textContent).not.toContain(macBookEnv.name);
  expect(footer.querySelector('button[aria-label^="Computer:"]')).toBeNull();
  await click(title);
  const computer = element(".conversation-menu .picker__info");
  expect(computer.textContent).toBe(`Runs on ${macBookEnv.name}`);
  expect(computer.closest("button")).toBeNull();
  expect(computer.querySelector("button")).toBeNull();
  await click(title);

  // Remounting the Home route restores the last-used computer from executionPreferences.history.
  await mount("/", { sameHost: true });
  const restoredButton = await until("restored computer picker never appeared", () =>
    element<HTMLButtonElement>('button[aria-label^="Computer:"]'),
  );
  expect(restoredButton.textContent).toContain("Alex's MacBook Pro");
});

it("shows Agent home only inside the picker while Home is selected", async () => {
  await mount("/", { mock: { world: "first-run" } });
  const picker = await until("computer picker never appeared", () =>
    element<HTMLButtonElement>('button[aria-label^="Computer:"]'),
  );
  const home = client.getSnapshot().personalSettings!.agentHome.path;
  const hero = element(".tasks-home--first .tasks-home__hero");
  expect(hero.querySelector(".hero__subtitle")).toBeNull();
  expect(document.body.textContent).not.toContain(home);
  await click(picker);
  const selected = element('[role="menuitemradio"][aria-checked="true"]');
  const folderId = selected.getAttribute("aria-describedby");
  expect(document.getElementById(folderId!)?.textContent).toBe(`Agent home: ${home}`);
  const laptop = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
    (row) => row.textContent?.includes("Alex's MacBook Pro"),
  );
  await click(laptop!);
  expect(picker.textContent).toContain("Alex's MacBook Pro");
  expect(hero.querySelector(".hero__subtitle")).toBeNull();
  await click(picker);
  expect(document.body.textContent).not.toContain(home);
});

it("keeps the first-run account prompt when there are no accounts", async () => {
  await mount("/", {
    mock: { world: "first-run" },
    hostClient: (source) => {
      vi.spyOn(source, "getSnapshot").mockReturnValue({ ...source.getSnapshot(), harnesses: [] });
      return source;
    },
  });
  expect(element(".tasks-home__hero .hero__subtitle").textContent).toBe(
    "Connect an AI account to start.",
  );
});

it("keeps an explicit task folder and its confirmation separate from Agent home", async () => {
  await mount("/?folder=/Users/person/Desktop");
  const picker = element('button[aria-label^="Computer:"]');
  expect(element(".task-folder-pill__path").textContent).toBe("/Users/person/Desktop");
  expect(element<HTMLInputElement>(".task-folder-bar__confirm input").checked).toBe(false);
  await click(picker);
  expect(document.querySelector(".picker__info")).toBeNull();
  await click(element('[role="menuitemradio"][aria-checked="true"]'));
  await click(element('button[aria-label="Clear folder and use Agent home"]'));
  expect(document.querySelector(".task-folder-bar")).toBeNull();
  await click(picker);
  expect(element(".picker__info").textContent).toContain(
    client.getSnapshot().personalSettings!.agentHome.path,
  );
});

it("restores the last used computer directly from pre-populated executionPreferences.history", async () => {
  await mount("/", {
    hostClient: (source) => {
      const snap = source.getSnapshot();
      const macBookEnv = snap.environments.find((env) => env.name === "Alex's MacBook Pro")!;
      const macBookHarness = snap.harnesses.find((h) => h.environmentId === macBookEnv.id)!;
      const macBookCatalog = macBookEnv.harnessCatalogs.find(
        (c) => c.harnessInstanceId === macBookHarness.id && c.status === "ready",
      )!;
      const model = macBookCatalog.models[0]!;
      void source.rememberExecution({
        selection: ExecutionSelectionSchema.parse({
          environmentId: EnvironmentIdSchema.parse(macBookEnv.id),
          harnessInstanceId: HarnessInstanceIdSchema.parse(macBookHarness.id),
          modelSelection: {
            modelId: model.modelId,
            options: {},
            providerId: model.providerId,
          },
        }),
      });
      return source;
    },
  });

  const macBookEnv = client
    .getSnapshot()
    .environments.find((env) => env.name === "Alex's MacBook Pro")!;
  const createThreadSpy = vi.spyOn(client, "createThread");

  const computerButton = await until("computer picker never appeared", () =>
    element<HTMLButtonElement>('button[aria-label^="Computer:"]'),
  );
  expect(computerButton.textContent).toContain("Alex's MacBook Pro");

  const field = await until("composer field never appeared", () => composerField(document.body));
  await write(field, "Check laptop battery");
  const sendButton = await until("Start task button never appeared", () =>
    element<HTMLButtonElement>('button[aria-label="Start task"]'),
  );
  await click(sendButton);
  await settle();

  await until("createThread was never called", () => {
    expect(createThreadSpy).toHaveBeenCalledTimes(1);
  });
  expect(createThreadSpy).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: macBookEnv.id }),
    expect.anything(),
  );
});
