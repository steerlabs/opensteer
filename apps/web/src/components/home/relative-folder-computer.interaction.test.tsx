// @vitest-environment happy-dom
import {
  EnvironmentIdSchema,
  ExecutionSelectionSchema,
  HarnessInstanceIdSchema,
} from "@opensteer/core";
import { expect, it } from "vitest";
import { composerField } from "../composer-editor.test-support.js";
import {
  click,
  client,
  element,
  mount,
  settle,
  until,
  watchStarts,
  write,
} from "../workspace/workspace.interaction.test-support.js";

it("aims a relative working folder at the main computer even when another Mac was last used", async () => {
  await mount("/?folder=notes", {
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
  await settle();

  const { environments, harnesses } = client.getSnapshot();
  const mainEnv = environments.find((env) => env.kind === "main")!;
  const create = watchStarts();

  await until("place line never named the main computer", () => {
    const place = element('[aria-label="Where this task starts"]');
    if (!place.textContent?.includes("Mac mini")) {
      throw new Error(`Still showing ${place.textContent ?? ""}`);
    }
    return place;
  });
  expect(document.querySelector('button[aria-label^="Computer:"]')).toBeNull();
  expect(document.querySelector('button[aria-label="Folder: notes"]')).not.toBeNull();

  const field = await until("composer field never appeared", () => composerField(document.body));
  await write(field, "Tidy notes");
  const sendButton = await until("Start task button never appeared", () =>
    element<HTMLButtonElement>('button[aria-label="Start task"]'),
  );
  await click(sendButton);
  await settle();

  await until("the task was never started", () => expect(create).toHaveBeenCalledOnce());
  const [command] = create.mock.calls[0]!;
  expect(command).toMatchObject({ folder: "notes" });
  // Main-computer starts omit environmentId so a queued start follows a main-computer move;
  // its AI account identifies the main computer it was written for.
  expect(command).not.toHaveProperty("environmentId");
  expect(
    harnesses.find(({ id }) => id === command.execution?.harnessInstanceId)?.environmentId,
  ).toBe(mainEnv.id);
});

it("names the main computer without a picker for a relative folder until cleared to Agent home", async () => {
  await mount("/?folder=notes");
  const macBookEnv = client
    .getSnapshot()
    .environments.find((env) => env.name === "Alex's MacBook Pro")!;
  const create = watchStarts();

  await until("place line never appeared", () =>
    expect(element('[aria-label="Where this task starts"]').textContent).toContain("Mac mini"),
  );
  expect(document.querySelector('button[aria-label^="Computer:"]')).toBeNull();

  // Clearing the relative folder to Agent home takes one step in its own menu and restores the picker.
  await click(element<HTMLButtonElement>('button[aria-label="Folder: notes"]'));
  await click(element<HTMLButtonElement>('[role="menuitemradio"][aria-checked="false"]'));
  expect(document.querySelector('button[aria-label="Folder: notes"]')).toBeNull();

  const computerButton = await until("computer picker never returned after clearing folder", () =>
    element<HTMLButtonElement>('button[aria-label^="Computer:"]'),
  );
  await click(computerButton);
  const laptopRow = await until("Alex's MacBook Pro row never appeared", () => {
    const candidate = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ].find((item) => item.textContent?.includes("Alex's MacBook Pro"));
    if (!candidate) throw new Error("Missing Alex's MacBook Pro row");
    return candidate;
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
  await write(field, "Run on laptop");
  const sendButton = await until("Start task button never appeared", () =>
    element<HTMLButtonElement>('button[aria-label="Start task"]'),
  );
  await click(sendButton);
  await settle();

  await until("the task was never started", () => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).toMatchObject({ environmentId: macBookEnv.id });
  expect(create.mock.calls[0]![0].folder).toBeUndefined();
});
