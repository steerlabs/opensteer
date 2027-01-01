// @vitest-environment happy-dom
import {
  EnvironmentIdSchema,
  ExecutionSelectionSchema,
  HarnessInstanceIdSchema,
} from "@opensteer/core";
import { act } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { composerField } from "../composer-editor.test-support.js";
import { composerDraftKey, composerDrafts, homeDraftId } from "../composer-drafts.js";
import {
  click,
  client,
  element,
  goTo,
  mount,
  root,
  setRoot,
  settle,
  until,
  watchStarts,
  write,
} from "../workspace/workspace.interaction.test-support.js";

it("picks a second computer in the real new-task composer, starts it there, and restores it from executionPreferences.history", async () => {
  await mount("/");
  const macBookEnv = client
    .getSnapshot()
    .environments.find((env) => env.name === "Alex's MacBook Pro")!;
  const create = watchStarts();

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

  await until("the task was never started", () => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).toMatchObject({ environmentId: macBookEnv.id });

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

it("says that a Cloud Computer is starting, not that an account is missing", async () => {
  await mount("/", {
    mock: { world: "first-run" },
    hostClient: (source) => {
      const { identityConfig, ...snapshot } = source.getSnapshot();
      vi.spyOn(source, "getSnapshot").mockReturnValue({
        ...snapshot,
        harnesses: [],
        identityConfig: { ...identityConfig!, homeKind: "cloud-computer" },
        machines: [],
      });
      return source;
    },
  });
  expect(document.body.textContent).toContain("Starting your Cloud Computer.");
  expect(document.querySelector(".tasks-home__hero .hero__subtitle")).toBeNull();
});

it("names a drafted folder by its name, and starts there on Send with nothing more to answer", async () => {
  await mount("/?folder=/Users/person/Clients/acme");
  const create = watchStarts();
  const folder = element<HTMLButtonElement>(
    'button[aria-label="Folder: /Users/person/Clients/acme"]',
  );
  expect(folder.textContent).toBe("acme");
  // Its path, which the line leaves out, is a hover away and in its menu.
  expect(folder.title).toBe("/Users/person/Clients/acme");
  await click(folder);
  expect(element('[role="menuitemradio"][aria-checked="true"]').textContent).toBe(
    "acme/Users/person/Clients/acme",
  );
  await click(folder);
  await write(composerField(document.body), "Tidy the proposals");
  const send = element<HTMLButtonElement>('button[aria-label="Start task"]');
  expect(send.disabled).toBe(false);
  await click(send);
  await until("the task was never started", () => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).toMatchObject({ folder: "/Users/person/Clients/acme" });
});

it("goes back to Agent home from the folder's own menu", async () => {
  await mount("/?folder=/Users/person/Desktop");
  const picker = element('button[aria-label^="Computer:"]');
  await click(picker);
  expect(document.querySelector(".picker__info")).toBeNull();
  await click(element('[role="menuitemradio"][aria-checked="true"]'));
  const folder = 'button[aria-label="Folder: /Users/person/Desktop"]';
  await click(element(folder));
  await click(element('[role="menuitemradio"][aria-checked="false"]'));
  expect(document.querySelector(folder)).toBeNull();
  // The menu and the name it hung from are gone: the person is back at their words.
  expect(document.activeElement).toBe(composerField(document.body));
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
  const create = watchStarts();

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

  await until("the task was never started", () => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).toMatchObject({ environmentId: macBookEnv.id });
});

it("starts a sleeping Cloud Computer on a click in the box and sends the task at once", async () => {
  const press = (isActive: boolean) =>
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive } });
  press(false);
  onTestFinished(() => void Reflect.deleteProperty(navigator, "userActivation"));
  const wake = vi
    .fn<(typeof client.rpc)["machines.wakeWorkspace"]>()
    .mockResolvedValue({ ok: true, data: {} });
  await mount("/", {
    hostClient(source) {
      const { environments, harnesses } = source.getSnapshot();
      const main = environments.find((env) => env.kind === "main")!;
      const account = harnesses.find((h) => h.environmentId === main.id)!;
      const model = main.harnessCatalogs.find(
        (c) => c.harnessInstanceId === account.id && c.status === "ready",
      )!.models[0]!;
      void source.rememberExecution({
        selection: ExecutionSelectionSchema.parse({
          environmentId: main.id,
          harnessInstanceId: account.id,
          modelSelection: { modelId: model.modelId, providerId: model.providerId, options: {} },
        }),
      });
      main.managedWorkspace = true;
      main.can = { executeTasks: true, wakeWorkspace: true };
      source.setEnvironmentConnected(main.id, false);
      Object.defineProperty(source.rpc, "machines.wakeWorkspace", {
        configurable: true,
        value: wake,
      });
      return source;
    },
  });
  const main = client.getSnapshot().environments.find((env) => env.kind === "main")!;
  const chosen = client.getSnapshot().executionPreferences.history[0]!;
  const create = watchStarts();
  const field = await until("no composer", () => composerField(document.body));
  expect(document.body.textContent).toContain(
    "Your Cloud Computer is asleep. It wakes when you use the message box.",
  );
  // The app's first page starts nothing.
  expect(wake).not.toHaveBeenCalled();
  await click(field);
  expect(document.body.textContent).toContain("Waking your computer…");
  await write(field, "Compile");
  expect(wake.mock.calls).toEqual([[{ environmentId: main.id }]]);
  await write(field, "Compile the app");
  const send = element<HTMLButtonElement>('button[aria-label="Start task"]');
  expect(send.disabled).toBe(false);
  await click(send);
  await until("missing task", () => expect(create).toHaveBeenCalledTimes(1));
  expect(create.mock.calls[0]![0]).toMatchObject({
    execution: { harnessInstanceId: chosen.harnessInstanceId },
    picked: false,
  });
  // No computer named is the main one.
  expect(create.mock.calls[0]![0]).not.toHaveProperty("environmentId");
  expect(wake).toHaveBeenCalledOnce();
  // Opened by the person, the page itself does.
  press(true);
  await mount("/", { sameHost: true });
  await until("opening New task started nothing", () => expect(wake).toHaveBeenCalledTimes(2));
});

it("explains a traffic rest before a press and does not wake on opening or writing", async () => {
  const wake = vi
    .fn<(typeof client.rpc)["machines.wakeWorkspace"]>()
    .mockResolvedValue({ ok: true, data: {} });
  await mount("/", {
    hostClient(source) {
      const main = source.getSnapshot().environments.find((env) => env.kind === "main")!;
      main.managedWorkspace = true;
      main.can = { executeTasks: true, wakeWorkspace: true };
      main.trafficRestUntil = "2099-01-08T00:00:00Z";
      source.setEnvironmentConnected(main.id, false);
      Object.defineProperty(source.rpc, "machines.wakeWorkspace", {
        configurable: true,
        value: wake,
      });
      return source;
    },
  });
  const field = await until("no composer", () => composerField(document.body));
  expect(document.body.textContent).toMatch(/traffic.*your time \(2099-01-08 00:00 UTC\)/iu);
  expect(document.body.textContent).not.toMatch(/Wake computer|Try again|wakes when/iu);
  await click(field);
  await write(field, "Check this branch");
  expect(wake).not.toHaveBeenCalled();
  expect(field.textContent).toContain("Check this branch");
});

const reset = "your time (2027-01-08 00:00 UTC).";

it.each([false, true])(
  "clears a failed wake after the computer starts (Account notice %s)",
  async (notice) => {
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: false },
    });
    onTestFinished(() => void Reflect.deleteProperty(navigator, "userActivation"));
    const wake = vi
      .fn<(typeof client.rpc)["machines.wakeWorkspace"]>()
      .mockResolvedValue({ ok: true, data: {} });
    const message = "This computer rests until 2027-01-08 00:00 UTC.";
    if (notice)
      wake.mockResolvedValueOnce({
        ok: false,
        error: {
          code: "runner_offline",
          reason: "workspace-wake-notice",
          retryable: false,
          message,
        },
      });
    else wake.mockRejectedValueOnce(new Error("No reply"));
    await mount("/", {
      hostClient(source) {
        const main = source.getSnapshot().environments.find((env) => env.kind === "main")!;
        main.managedWorkspace = true;
        main.can = { executeTasks: true, wakeWorkspace: true };
        source.setEnvironmentConnected(main.id, false);
        Object.defineProperty(source.rpc, "machines.wakeWorkspace", {
          configurable: true,
          value: wake,
        });
        return source;
      },
    });
    const field = await until("no composer", () => composerField(document.body));
    const button = [...document.querySelectorAll("button")].find(
      (item) => item.textContent === "Wake computer",
    )!;
    await click(notice ? field : button);
    expect(document.body.textContent).toContain(notice ? reset : "Couldn't confirm");
    await click(notice ? button : field);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("Waking your computer…");
    expect(document.body.textContent).not.toContain("Couldn't confirm");
    expect(document.body.textContent).not.toContain(reset);
  },
);

it.each(["failure", "notice", "timeout"])(
  "shows a fresh typing notice after a manual wake %s",
  async (first) => {
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: false },
    });
    onTestFinished(() => void Reflect.deleteProperty(navigator, "userActivation"));
    const wake = vi.fn<(typeof client.rpc)["machines.wakeWorkspace"]>();
    const reply = (message: string) => ({
      ok: false as const,
      error: {
        code: "runner_offline" as const,
        reason: "workspace-wake-notice",
        retryable: false,
        message,
      },
    });
    const earlier = "We can't measure your computer's traffic right now.";
    const latest = "This computer rests until 2027-01-08 00:00 UTC.";
    if (first === "failure") wake.mockRejectedValueOnce(new Error("No reply"));
    else if (first === "notice") wake.mockResolvedValueOnce(reply(earlier));
    else wake.mockResolvedValueOnce({ ok: true, data: {} });
    wake.mockResolvedValueOnce(reply(latest));
    await mount(`/?draft=wake-${first}`, {
      hostClient(source) {
        const main = source.getSnapshot().environments.find((env) => env.kind === "main")!;
        main.managedWorkspace = true;
        main.can = { executeTasks: true, wakeWorkspace: true };
        source.setEnvironmentConnected(main.id, false);
        Object.defineProperty(source.rpc, "machines.wakeWorkspace", {
          configurable: true,
          value: wake,
        });
        return source;
      },
    });
    const field = await until("no composer", () => composerField(document.body));
    const button = [...document.querySelectorAll("button")].find(
      (item) => item.textContent === "Wake computer",
    )!;
    if (first === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => button.click());
      if (first === "timeout") await act(async () => vi.advanceTimersByTimeAsync(180_000));
    } finally {
      if (first === "timeout") vi.useRealTimers();
    }
    expect(document.body.textContent).toContain(
      first === "notice" ? earlier : first === "timeout" ? "hasn't connected" : "Couldn't confirm",
    );
    await write(field, "Please check");
    expect(wake).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain(reset);
    expect(document.body.textContent).not.toContain(earlier);
    expect(document.body.textContent).not.toMatch(/Couldn't confirm|hasn't connected/u);
    wake.mockRejectedValueOnce(new Error("No reply"));
    await click(
      [...document.querySelectorAll("button")].find((item) => item.textContent === "Try again")!,
    );
    expect(document.body.textContent).not.toContain(reset);
  },
);

it("shows a later Account notice over the estimate for a slow wake", async () => {
  const message = "This computer rests until 2027-01-08 00:00 UTC.";
  const wake = vi.fn<(typeof client.rpc)["machines.wakeWorkspace"]>().mockResolvedValue({
    ok: false,
    error: { code: "runner_offline", reason: "workspace-wake-notice", retryable: false, message },
  });
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
  onTestFinished(() => void Reflect.deleteProperty(navigator, "userActivation"));
  await mount("/", {
    hostClient(source) {
      const main = source.getSnapshot().environments.find((env) => env.kind === "main")!;
      main.managedWorkspace = true;
      main.can = { executeTasks: true, wakeWorkspace: true };
      const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
      main.workspaceReturn = { reason: "waking", expectedAt: expiresAt, expiresAt };
      source.setEnvironmentConnected(main.id, false);
      Object.defineProperty(source.rpc, "machines.wakeWorkspace", {
        configurable: true,
        value: wake,
      });
      return source;
    },
  });
  await until("no composer", () => composerField(document.body));
  expect(wake).toHaveBeenCalledOnce();
  const notice = element('[data-about="computer"]');
  expect(notice.textContent).toContain(reset);
  expect(notice.textContent).not.toContain("Still waking, can take 5 min");
});

it("can wake the only Cloud Computer explicitly, with no picker or second device", async () => {
  const wake = vi.fn<(typeof client.rpc)["machines.wakeWorkspace"]>().mockResolvedValue({
    ok: true,
    data: {},
  });
  await mount("/", {
    hostClient(source) {
      const { environments } = source.getSnapshot();
      const main = environments.find((env) => env.kind === "main")!;
      environments.splice(0, environments.length, main);
      main.managedWorkspace = true;
      main.can = { executeTasks: false, wakeWorkspace: true };
      source.setEnvironmentConnected(main.id, false);
      Object.defineProperty(source.rpc, "machines.wakeWorkspace", {
        configurable: true,
        value: wake,
      });
      return source;
    },
  });
  const { environments, deploymentId, user } = client.getSnapshot();
  const target = environments[0]!.id;
  const create = watchStarts();
  await write(await until("no composer", () => composerField(document.body)), "Build my project");
  expect(wake).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Your Cloud Computer is offline.");
  expect(document.body.textContent).not.toMatch(/incur charges|cost money/u);
  const button = [...document.querySelectorAll("button")].find(
    (item) => item.textContent === "Wake computer",
  )!;
  await click(button);
  expect(wake).toHaveBeenCalledExactlyOnceWith({ environmentId: target });
  expect(document.body.textContent).toContain("Waking your computer");
  const key = composerDraftKey(
    { deploymentId: deploymentId!, userId: user!.id },
    { kind: "task", draftId: homeDraftId },
  );
  await until("missing destination", () =>
    expect(composerDrafts.read(key)?.workspaceTarget?.environmentId).toBe(target),
  );
  await act(async () => {
    environments[0]!.can = { executeTasks: true };
    client.setEnvironmentConnected(target, true);
  });
  expect(document.body.textContent).not.toContain("Waking your computer");
  expect(composerField(document.body).textContent).toContain("Build my project");
  expect(create).not.toHaveBeenCalled();
});

it("keeps a guest's Codex draft through a shutdown without asking for AI setup", async () => {
  const wake = vi.fn<(typeof client.rpc)["machines.wakeWorkspace"]>().mockResolvedValue({
    ok: false,
    error: { code: "conflict", reason: "workspace-stopped", retryable: false, message: "Stopped." },
  });
  await mount("/", {
    hostClient(source) {
      const { environments, harnesses } = source.getSnapshot();
      const main = environments.find((env) => env.kind === "main")!;
      const codex = harnesses.find((h) => h.environmentId === main.id && h.driverKind === "codex")!;
      environments.splice(0, environments.length, main);
      harnesses.splice(0, harnesses.length, codex);
      main.harnessCatalogs = main.harnessCatalogs.filter((c) => c.harnessInstanceId === codex.id);
      main.managedWorkspace = true;
      main.guestComputer = true;
      main.ownKeyOnly = true;
      Object.defineProperty(source.rpc, "machines.wakeWorkspace", {
        configurable: true,
        value: wake,
      });
      return source;
    },
  });
  const create = watchStarts();
  const send = () => element<HTMLButtonElement>('button[aria-label="Start task"]');
  const model = () => element('[aria-label^="Agent and model: Codex"]').getAttribute("aria-label");
  const before = model();
  await write(composerField(document.body), "Check the totals");
  expect(send().disabled).toBe(false);

  const main = client.getSnapshot().environments[0]!;
  await act(async () => {
    main.can = { executeTasks: false, wakeWorkspace: true };
    client.setEnvironmentConnected(main.id, false);
  });
  expect(element('[data-about="computer"]').textContent).toContain(
    "Your Cloud Computer is offline",
  );
  expect(document.querySelector('.composer__footer a[href="/settings/ai"]')).toBeNull();
  expect(send().disabled).toBe(true);
  await click(element('[data-about="computer"] .btn'));
  expect(wake).toHaveBeenCalledExactlyOnceWith({ environmentId: main.id });
  expect(element('[data-about="computer"]').textContent).toContain("Choose Start computer");
  expect(document.querySelector('.composer__footer a[href="/settings/ai"]')).toBeNull();
  expect(send().disabled).toBe(true);

  await act(async () => {
    client.getSnapshot().environments[0]!.can = { executeTasks: true };
    client.setEnvironmentConnected(main.id, true);
  });
  expect(document.querySelector('[data-about="computer"]')).toBeNull();
  expect(model()).toBe(before);
  expect(composerField(document.body).textContent).toContain("Check the totals");
  expect(send().disabled).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

async function selectWorkspaceForDraft(state: "sleeping" | "online") {
  let target = "";
  await mount("/", {
    hostClient(source) {
      const environment = source
        .getSnapshot()
        .environments.find((e) => e.name === "Alex's MacBook Pro")!;
      target = environment.id;
      environment.managedWorkspace = true;
      if (state === "sleeping") {
        environment.can = { executeTasks: false, wakeWorkspace: true };
        source.setEnvironmentConnected(target, false);
      }
      return source;
    },
  });
  const wake = vi.fn<(typeof client.rpc)["machines.wakeWorkspace"]>().mockResolvedValue({
    ok: true,
    data: {},
  });
  Object.defineProperty(client.rpc, "machines.wakeWorkspace", { configurable: true, value: wake });
  const create = watchStarts();
  const field = await until("no field", () => composerField(document.body));
  await write(field, "Check this branch");
  await click(element<HTMLButtonElement>('button[aria-label^="Computer:"]'));
  const row = await until("no workspace in the computer picker", () => {
    const label = state === "online" ? "Alex's MacBook Pro" : "Wake if asleep";
    const found = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent?.includes(label),
    );
    if (!found) throw new Error("No workspace");
    return found;
  });
  expect(row.getAttribute("aria-disabled")).toBe("false");
  await click(row);
  expect(wake).not.toHaveBeenCalled();
  const { deploymentId, user } = client.getSnapshot();
  const key = composerDraftKey(
    { deploymentId: deploymentId!, userId: user!.id },
    { kind: "task", draftId: homeDraftId },
  );
  await until("the workspace was not saved with its draft", () =>
    expect(composerDrafts.read(key)?.workspaceTarget?.environmentId).toBe(target),
  );
  return { create, target, wake, key };
}

async function selectSleepingComputer() {
  const selected = await selectWorkspaceForDraft("sleeping");
  const button = await until("no explicit wake action", () => {
    const found = [...document.querySelectorAll("button")].find(
      (item) => item.textContent === "Wake Linux",
    );
    if (!found) throw new Error("Wake button missing");
    return found;
  });
  expect(document.body.textContent).toContain("can cost money");
  return { ...selected, button };
}

function closeWindow() {
  act(() => root?.unmount());
  setRoot(null);
  document.body.replaceChildren();
}

it("keeps a new task's file when the computer list arrives after the signed-in session", async () => {
  await mount("/");
  const { environments, deploymentId, user } = client.getSnapshot();
  const main = environments.find((environment) => environment.kind === "main")!;
  const key = composerDraftKey(
    { deploymentId: deploymentId!, userId: user!.id },
    { kind: "task", draftId: homeDraftId },
  );
  closeWindow();
  const mention = "[film.mov](./Uploads/film.mov)";
  const file = {
    name: "film.mov",
    mediaType: "video/quicktime",
    sizeBytes: 30_000_000,
    part: null,
    mention,
    mentionPlace: JSON.stringify(["folder", main.id, null]),
  };
  await composerDrafts.update(key, { text: "Check this", files: [file] });
  const computers = environments.splice(0);
  await mount("/", { sameHost: true });
  await until("missing composer", () =>
    expect(composerField(document.body).textContent).toContain("Check this"),
  );
  expect(element<HTMLButtonElement>('button[aria-label="Start task"]').disabled).toBe(true);
  await act(async () => {
    client.getSnapshot().environments.push(...computers);
    client.setEnvironmentConnected(main.id, true);
  });
  await until("file still waiting", () =>
    expect(element<HTMLButtonElement>('button[aria-label="Start task"]').disabled).toBe(false),
  );
  expect(await composerDrafts.transaction((store) => store.read(key)?.files)).toEqual([file]);
});

it.each(["sleep", "removal"])(
  "does not redirect an online Linux draft to Home after %s",
  async (change) => {
    const { target, wake, create } = await selectWorkspaceForDraft("online");
    expect(document.body.textContent).not.toContain("Wake Linux");
    const start = () => element<HTMLButtonElement>('button[aria-label="Start task"]');
    expect(start().disabled).toBe(false);
    const environments = client.getSnapshot().environments;
    const index = environments.findIndex((item) => item.id === target);
    expect(index).toBeGreaterThanOrEqual(0);
    if (change === "sleep") {
      closeWindow();
      environments[index]!.can = { executeTasks: false, wakeWorkspace: true };
      client.setEnvironmentConnected(target, false);
      await mount("/", { sameHost: true });
      expect(document.body.textContent).toContain("Wake Linux");
    } else {
      await act(async () => {
        environments.splice(index, 1);
        client.setEnvironmentConnected(target, false);
      });
      expect(document.body.textContent).toContain("Use Mac mini");
    }
    expect(start().disabled).toBe(true);
    expect(composerField(document.body).textContent).toContain("Check this branch");
    expect(wake).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  },
);

it("leaves a sleeping fallback alone on open and input after a draft’s computer is removed", async () => {
  const { target, wake } = await selectSleepingComputer();
  closeWindow();
  const environments = client.getSnapshot().environments;
  environments.splice(
    environments.findIndex((e) => e.id === target),
    1,
  );
  const main = environments.find((e) => e.kind === "main")!;
  main.managedWorkspace = true;
  main.can = { executeTasks: true, wakeWorkspace: true };
  client.setEnvironmentConnected(main.id, false);
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
  onTestFinished(() => void Reflect.deleteProperty(navigator, "userActivation"));
  await mount("/", { sameHost: true });
  expect(document.body.textContent).toContain("Use Mac mini");
  expect(wake).not.toHaveBeenCalled();
  const field = composerField(document.body);
  await click(field);
  await write(field, "Check this branch again");
  expect(wake).not.toHaveBeenCalled();
  const choose = [...document.querySelectorAll("button")].find(
    (item) => item.textContent === "Use Mac mini",
  );
  await click(choose!);
  await click(field);
  expect(wake.mock.calls).toEqual([[{ environmentId: main.id }]]);
});

it.each(["removed", "unlinked", "another login"])(
  "requires a deliberate switch before using Home for a Linux draft after %s",
  async (change) => {
    const { target, wake, create, key } = await selectSleepingComputer();
    closeWindow();
    const environments = client.getSnapshot().environments;
    if (change === "removed")
      environments.splice(
        environments.findIndex((e) => e.id === target),
        1,
      );
    else if (change === "unlinked")
      environments.find((e) => e.id === target)!.can = { executeTasks: false };
    else
      await composerDrafts.update(key, {
        workspaceTarget: { scope: "earlier session", environmentId: target },
      });
    await mount("/", { sameHost: true });
    const fallback = await until("no choice to use Home", () => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => item.textContent === "Use Mac mini",
      );
      if (!button) throw new Error("missing fallback");
      return button;
    });
    expect(element<HTMLButtonElement>('button[aria-label="Start task"]').disabled).toBe(true);
    await click(fallback);
    await until("the previous target was not cleared", () =>
      expect(composerDrafts.read(key)?.workspaceTarget).toBeUndefined(),
    );
    expect(composerField(document.body).textContent).toContain("Check this branch");
    expect(element<HTMLButtonElement>('button[aria-label="Start task"]').disabled).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  },
);

it("keeps the wake target with one draft when visiting another new task", async () => {
  const { key, create, wake } = await selectSleepingComputer();
  await act(async () => goTo!("/?draft=other"));
  expect(composerField(document.body).textContent).not.toContain("Check this branch");
  expect(document.body.textContent).not.toContain("Wake Linux");
  await act(async () => goTo!("/"));
  expect(composerField(document.body).textContent).toContain("Check this branch");
  expect(document.body.textContent).toContain("Wake Linux");
  closeWindow();
  expect(await composerDrafts.discard(key, composerDrafts.read(key)?.revision)).toBe("discarded");
  await mount("/", { sameHost: true });
  expect(document.body.textContent).not.toContain("Wake Linux");
  expect(create).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
});

it("keeps a wake notice with a different time format as written", async () => {
  const { button, wake } = await selectSleepingComputer();
  const message = "This computer rests until 2027-01-08 00:00 UTC+1. What was running has stopped.";
  wake.mockResolvedValueOnce({
    ok: false,
    error: { code: "runner_offline", reason: "workspace-wake-notice", retryable: false, message },
  });
  await click(button);
  expect(document.body.textContent).toContain(message);
});

it("shows just the Account's wake notice and keeps the draft for a retry", async () => {
  const { button, create, wake } = await selectSleepingComputer();
  const message = "This computer rests until 2027-01-08 00:00 UTC.";
  wake.mockResolvedValueOnce({
    ok: false,
    error: { code: "runner_offline", reason: "workspace-wake-notice", retryable: false, message },
  });
  await click(button);
  expect(document.body.textContent).toContain(reset);
  expect(document.body.textContent).not.toMatch(/Couldn't confirm|Waking it can cost money/u);
  expect(composerField(document.body).textContent).toContain("Check this branch");
  expect(create).not.toHaveBeenCalled();
  wake.mockResolvedValueOnce({
    ok: false,
    error: { code: "runner_offline", retryable: false, message: "Earlier Home reply" },
  });
  const retry = [...document.querySelectorAll("button")].find(
    (item) => item.textContent === "Try again",
  );
  await click(retry!);
  expect(document.body.textContent).toContain("Couldn't confirm the wake request");
  expect(document.body.textContent).not.toContain("Earlier Home reply");
  expect(document.body.textContent).not.toContain(reset);
});

it("directs a web user to the website after a manual stop", async () => {
  const { button, create, wake } = await selectSleepingComputer();
  wake.mockResolvedValueOnce({
    ok: false,
    error: { code: "conflict", reason: "workspace-stopped", retryable: false, message: "Stopped." },
  });
  await click(button);
  expect(document.body.textContent).toContain("Linux was stopped manually");
  expect(document.body.textContent).toContain(
    "Open your Cloud Computer page on the Opensteer website.",
  );
  expect(document.body.textContent).not.toContain("desktop or mobile app");
  expect(document.body.textContent).toContain("Start Linux");
  expect(document.body.textContent).not.toContain("Try again");
  expect(composerField(document.body).textContent).toContain("Check this branch");
  expect(wake).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
});

it("keeps the target over a reload, never repeats the wake, and sends only on the chosen computer", async () => {
  const { button, create, target, wake, key } = await selectSleepingComputer();
  await click(button);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(wake).toHaveBeenCalledWith({ environmentId: target });
  expect(document.body.textContent).toContain("Waking Linux");
  expect(create).not.toHaveBeenCalled();
  closeWindow();
  await mount("/", { sameHost: true });
  expect(document.body.textContent).toContain("Wake Linux");
  expect(element<HTMLButtonElement>('button[aria-label="Start task"]').disabled).toBe(true);
  expect(wake).toHaveBeenCalledTimes(1);
  await act(async () => {
    client.getSnapshot().environments.find((e) => e.id === target)!.can = { executeTasks: true };
    client.setEnvironmentConnected(target, true);
  });
  await until("waiting after reconnect", () => {
    expect(document.body.textContent).not.toContain("Waking Linux");
    expect(composerField(document.body).textContent).toContain("Check this branch");
  });
  expect(create).not.toHaveBeenCalled();
  await click(element<HTMLButtonElement>('button[aria-label="Start task"]'));
  await until("wrong task destination", () =>
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ environmentId: target })),
  );
  expect(create).toHaveBeenCalledTimes(1);
  await until("the sent draft still has a target", () =>
    expect(composerDrafts.read(key)?.workspaceTarget).toBeUndefined(),
  );
});

it("says in the message box why the company's AI can't start a task, and offers no sign-in the company does", async () => {
  await mount("/", {
    hostClient: (source) => {
      source.mockCompany("no-key");
      return source;
    },
  });
  const field = await until("composer field never appeared", () => composerField(document.body));
  await until("the field never said so", () =>
    expect(field.getAttribute("aria-placeholder")).toMatch(
      /^Acme AI: There is no key from Acme for this AI account\./,
    ),
  );
  await click(await until("no AI pill", () => element(".composer button[aria-haspopup=dialog]")));
  await until("the picker never opened", () =>
    expect(document.body.textContent).toContain("Manage accounts"),
  );
  expect(
    [...document.querySelectorAll("button")].map(({ textContent }) => textContent),
  ).not.toContain("Sign in");
});

it("hides the notice during a quiet Cloud Computer restart without offering wake", async () => {
  await mount("/", {
    hostClient(source) {
      const { environments } = source.getSnapshot();
      const main = environments.find((env) => env.kind === "main")!;
      environments.splice(0, environments.length, main);
      main.managedWorkspace = true;
      main.can = { executeTasks: false, wakeWorkspace: true };
      main.workspaceReturn = {
        reason: "updating",
        expectedAt: "2026-12-26T12:02:00.000Z",
        expiresAt: "2026-12-26T12:04:00.000Z",
      };
      source.setEnvironmentConnected(main.id, false);
      return source;
    },
  });
  const noticeTitles = () =>
    [...document.querySelectorAll(".composer-notice__title")].map((el) => el.textContent ?? "");
  await until("updating notice never appeared", () => {
    expect(noticeTitles()).toEqual(["Updating, about 2 min"]);
  });

  await act(async () => {
    const main = client.getSnapshot().environments.find((env) => env.kind === "main")!;
    main.workspaceReturn = {
      reason: "updating",
      expectedAt: "2026-12-26T12:02:00.000Z",
      expiresAt: "2026-12-26T12:04:00.000Z",
      quiet: true,
    };
    client.setEnvironmentConnected(main.id, false);
  });
  await until("quiet notice stayed visible", () => {
    expect(noticeTitles()).toEqual([]);
  });
  expect(document.body.textContent).not.toContain("Wake computer");
  expect(element<HTMLButtonElement>('button[aria-label="Start task"]').disabled).toBe(true);
});
