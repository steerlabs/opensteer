// @vitest-environment happy-dom
import { ExecutionSelectionSchema } from "@opensteer/core";
import { act } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  homeSetupStarter,
  homeSuggestionsKey,
  pluginDataVersion,
  readHomeSuggestions,
  type HomeSuggestion,
  type HostSnapshot,
} from "@opensteer/client/host";
import { callPluginTool } from "@opensteer/client/plugins";
import { cloudFirstMinutes, cloudFirstStarters } from "@opensteer/client/computers";
import { composerField, composerText } from "../composer-editor.test-support.js";
import {
  composerDraftKeyFor,
  composerDrafts,
  createComposerDraftStore,
  homeDraftId,
} from "../composer-drafts.js";
import {
  click,
  client,
  deferred,
  element,
  goTo,
  history as visited,
  mount,
  root,
  settle,
  until,
  watchStarts,
  write,
} from "../workspace/workspace.interaction.test-support.js";

const pluginId = `plg_${homeSuggestionsKey}`;
const plan = {
  id: "plan",
  title: "Plan the week",
  detail: "Use my calendar",
  text: "Help me plan the week",
};
const review = {
  id: "review",
  title: "Review the notes",
  detail: "Find decisions from this week",
  text: "Summarize the decisions in my notes",
};
const prepare = {
  id: "prepare",
  title: "Prepare an update",
  detail: "Draft a team update",
  text: "Draft this week's team update",
};
const organize = {
  id: "organize",
  title: "Organize documents",
  detail: "Group related documents",
  text: "Help me organize my documents",
};

function suggestionTitles() {
  return [...document.querySelectorAll(".hero__suggestion-row > .hero__suggestion")].map(
    (button) => button.querySelector(".hero__suggestion-title")?.textContent,
  );
}

function expectSuggestions(...titles: string[]) {
  return until("Home displayed unexpected suggestions", () => {
    expect(suggestionTitles()).toEqual(titles);
  });
}

async function focusOutsideHome() {
  const target = document.body.appendChild(document.createElement("button"));
  await act(async () => target.focus());
  expect(document.activeElement).toBe(target);
}

async function upsertSuggestions(...items: HomeSuggestion[]) {
  const version = pluginDataVersion(client.getSnapshot(), pluginId);
  await act(async () => {
    await callPluginTool(client, {
      pluginId,
      tool: "upsert",
      input: { items: items.map((item) => ({ ...item })) },
      idempotencyKey: crypto.randomUUID(),
    });
  });
  expect(pluginDataVersion(client.getSnapshot(), pluginId)).toBeGreaterThan(version);
}

it("shows only Set up Opensteer while setup is offered, and hides it when plugin access is off", async () => {
  await mount("/", { mock: { suggestions: { setup: "offered", items: [plan, review] } } });
  await expectSuggestions(homeSetupStarter.title);
  expect(element(".hero__suggestion--featured").textContent).toContain(homeSetupStarter.title);

  await act(async () => {
    await client.dispatch({
      type: "access.set",
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" },
      idempotencyKey: crypto.randomUUID(),
    });
  });
  await expectSuggestions();
  expect(document.querySelector(".hero__suggestions")).toBeNull();
});

it("keeps the suggestions area hidden without the plugin", async () => {
  await mount("/");
  expect(document.querySelector(".hero__suggestions")).toBeNull();
});

it("fills the composer with Home setup, selects the Home computer, and waits for Send", async () => {
  await mount("/", { mock: { suggestions: { setup: "offered" } } });
  await expectSuggestions(homeSetupStarter.title);
  const create = watchStarts();
  const computerPicker = () => element<HTMLButtonElement>('button[aria-label^="Computer:"]');

  await click(computerPicker());
  const laptop = [...document.querySelectorAll('[role="menuitemradio"]')].find((row) =>
    row.textContent?.includes("Alex's MacBook Pro"),
  );
  expect(laptop).toBeDefined();
  await click(laptop!);
  expect(computerPicker().textContent).toContain("Alex's MacBook Pro");

  await click(element(".hero__suggestion"));
  await until("Home setup did not fill and focus the composer", () => {
    const field = composerField(document.body);
    expect(composerText(field)).toBe(homeSetupStarter.text);
    expect(document.activeElement).toBe(field);
    expect(computerPicker().textContent).toContain("Mac mini");
  });
  expect(suggestionTitles()).toEqual([]);
  expect(create).not.toHaveBeenCalled();
});

it("dismisses Home setup before the server responds and persists the dismissal", async () => {
  await mount("/", { mock: { suggestions: { setup: "offered" } } });
  await expectSuggestions(homeSetupStarter.title);
  const serverCall = client.rpc["plugins.call"];
  const allowDismissal = deferred<void>();
  const call = vi.fn<typeof serverCall>(async (...args) => {
    if (args[0].tool === "setSetup") await allowDismissal.promise;
    return serverCall(...args);
  });
  Object.defineProperty(client.rpc, "plugins.call", { configurable: true, value: call });

  const dismiss = element<HTMLButtonElement>('button[aria-label="Dismiss Set up Opensteer"]');
  expect(dismiss.parentElement?.querySelector(".hero__suggestion")).toBe(dismiss.previousSibling);
  await act(async () => dismiss.focus());
  await click(dismiss);
  expect(suggestionTitles()).toEqual([]);
  expect(call).toHaveBeenCalledWith(
    expect.objectContaining({ tool: "setSetup", input: { state: "dismissed" } }),
    undefined,
  );
  expect((await readHomeSuggestions(client, pluginId)).setup).toBe("offered");
  expect(composerText(composerField(document.body))).toBe("");

  await act(async () => allowDismissal.resolve());
  expect((await readHomeSuggestions(client, pluginId)).setup).toBe("dismissed");
  expect(suggestionTitles()).toEqual([]);
});

it("shows three unexpired rows on a Home with existing tasks and updates on plugin data notices", async () => {
  const expired = { ...organize, id: "expired", expiresAt: "2000-01-01T00:00:00Z" };
  await mount("/", {
    mock: { suggestions: { setup: "done", items: [expired, plan, review, prepare, organize] } },
  });
  await expectSuggestions(plan.title, review.title, prepare.title);
  expect(document.querySelector(".tasks-home--first")).toBeNull();

  await focusOutsideHome();
  await upsertSuggestions(organize);
  await expectSuggestions(organize.title, plan.title, review.title);
});

it("holds live updates through focus moves inside Home and drops dismissed rows before focus leaves", async () => {
  await mount("/", { mock: { suggestions: { setup: "done", items: [plan, review] } } });
  await expectSuggestions(plan.title, review.title);
  const field = composerField(document.body);
  await act(async () => field.focus());

  await upsertSuggestions(prepare);
  expect(suggestionTitles()).toEqual([plan.title, review.title]);

  const dismiss = element<HTMLButtonElement>(`button[aria-label="Dismiss ${plan.title}"]`);
  await act(async () => dismiss.focus());
  expect(suggestionTitles()).toEqual([plan.title, review.title]);
  await click(dismiss);
  expect(suggestionTitles()).toEqual([review.title]);
  expect((await readHomeSuggestions(client, pluginId)).items.map(({ id }) => id)).toEqual([
    prepare.id,
    review.id,
  ]);

  await focusOutsideHome();
  await expectSuggestions(prepare.title, review.title);
});

it("hides suggestions for text typed in the open composer and restores them when text is cleared", async () => {
  await mount("/", { mock: { suggestions: { setup: "done", items: [plan] } } });
  await expectSuggestions(plan.title);
  const field = composerField(document.body);

  await write(field, "My own draft");
  await expectSuggestions();
  expect(composerText(field)).toBe("My own draft");
  await write(field, "");
  await expectSuggestions(plan.title);
});

it("hides suggestions when an open draft stages a file without text", async () => {
  const draftId = "with-file";
  await mount(`/?draft=${draftId}`, { mock: { suggestions: { setup: "done", items: [plan] } } });
  await expectSuggestions(plan.title);
  const { deploymentId, user } = client.getSnapshot();
  const key = composerDraftKeyFor(deploymentId, user?.id, { kind: "task", draftId });
  if (!key) throw new Error("Missing draft key");

  await act(async () => {
    await composerDrafts.update(key, {
      files: [{ mediaType: "text/plain", name: "notes.txt", part: null, sizeBytes: 1 }],
    });
  });
  await expectSuggestions();
  expect(composerText(composerField(document.body))).toBe("");
});

/** Opensteer on a Cloud Computer, as its person first opens it. */
async function mountOnCloud(world: "first-run" | "seeded", path = "/", keyOnly = false) {
  await mount(path, {
    mock: { world, suggestions: { setup: "offered", items: [plan] } },
    hostClient: (source) => {
      const { identityConfig, ...snapshot } = source.getSnapshot();
      vi.spyOn(source, "getSnapshot").mockReturnValue({
        ...snapshot,
        identityConfig: { ...identityConfig!, homeKind: "cloud-computer" },
        ...(keyOnly
          ? {
              environments: snapshot.environments
                .filter((env) => env.kind === "main")
                .map((env) => ({
                  ...env,
                  managedWorkspace: true as const,
                  ownKeyOnly: true as const,
                  harnessCatalogs: [],
                })),
              harnesses: [],
            }
          : {}),
      });
      return source;
    },
  });
}

it("asks a new Cloud Computer's person what it should do first, and leaves the rest for later", async () => {
  await mountOnCloud("first-run");
  await expectSuggestions(...cloudFirstStarters.map(({ title }) => title));
  expect(element(".hero__title").textContent).toBe(cloudFirstMinutes.title);
  expect(document.body.textContent).not.toContain(homeSetupStarter.title);
  expect(document.querySelector(".hero__suggestion-dismiss")).toBeNull();

  const create = watchStarts();
  await click(element(".hero__suggestion"));
  await until("the first task did not fill and focus the composer", () => {
    const field = composerField(document.body);
    expect(composerText(field).trim()).toBe(cloudFirstStarters[0]!.text.trim());
    expect(document.activeElement).toBe(field);
  });
  expect(create).not.toHaveBeenCalled();
});

it("asks as ever on a Cloud Computer once there are tasks", async () => {
  await mountOnCloud("seeded");
  await expectSuggestions(homeSetupStarter.title);
  expect(element(".hero__title").textContent).not.toBe(cloudFirstMinutes.title);
});

it("asks as ever on a computer of the person's own", async () => {
  await mount("/", { mock: { world: "first-run", suggestions: { setup: "offered" } } });
  await expectSuggestions(homeSetupStarter.title);
  expect(element(".hero__title").textContent).not.toBe(cloudFirstMinutes.title);
});

/** What a page is told only after it is drawn: which computer it is on, or its tasks. */
type Lacks = (known: HostSnapshot) => Partial<HostSnapshot>;
const later: Record<string, Lacks> = {
  computer: ({ loadedResources }) => ({
    identityConfig: null,
    loadedResources: loadedResources.filter((kind) => kind !== "identity"),
  }),
  tasks: () => ({ activeTasks: [], tasks: null }),
  accounts: ({ loadedResources }) => ({
    harnesses: [],
    loadedResources: loadedResources.filter((kind) => !kind.startsWith("harness")),
  }),
};

/** As `mountOnCloud`, but the page is told one thing later: `arrive` tells it. */
async function mountBefore(
  missing: keyof typeof later,
  path: string,
  {
    homeKind = "cloud-computer" as "cloud-computer" | "mac",
    world = "first-run" as "first-run" | "seeded",
  } = {},
) {
  let lacks: Lacks | null = later[missing]!;
  let shown: {
    readonly from: HostSnapshot;
    readonly lacks: Lacks | null;
    readonly snapshot: never;
  } | null = null;
  const listeners = new Set<() => void>();
  await mount(path, {
    mock: { world, suggestions: { setup: "offered" } },
    hostClient: (source) => {
      const read = source.getSnapshot.bind(source);
      const subscribe = source.subscribe.bind(source);
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const from = read();
        if (shown?.from !== from || shown.lacks !== lacks) {
          const { identityConfig, ...rest } = from;
          const known = { ...rest, identityConfig: { ...identityConfig!, homeKind } };
          shown = { from, lacks, snapshot: { ...known, ...lacks?.(from) } as never };
        }
        return shown.snapshot;
      });
      vi.spyOn(source, "subscribe").mockImplementation((listener) => {
        const stop = subscribe(listener);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          stop();
        };
      });
      return source;
    },
  });
  return async (changed: Lacks | null = null) => {
    lacks = changed;
    act(() => listeners.forEach((listener) => listener()));
    await settle();
  };
}
const address = () => visited.at(-1)?.hash ?? "";
const written = () => composerText(composerField(document.body));

it("keeps Home suggestions for existing tasks even when the computer kind is unreadable", async () => {
  const arrive = await mountBefore("computer", "/", { world: "seeded" });
  await expectSuggestions(homeSetupStarter.title);
  await arrive((state) => ({
    ...later.computer!(state),
    activeTasks: [],
    unreadableResources: ["identity"],
  }));
  await click(element('button[aria-label="Dismiss Set up Opensteer"]'));
  await expectSuggestions();
  await upsertSuggestions(plan, review);
  await expectSuggestions(plan.title, review.title);
});

it("offers setup on a person's own computer before the task list arrives", async () => {
  await mountBefore("tasks", "/", { homeKind: "mac" });
  await expectSuggestions(homeSetupStarter.title);
});

it.each(["computer", "tasks"] as const)(
  "offers the first Cloud Computer tasks with the composer focused and the %s arriving last",
  async (missing) => {
    const arrive = await mountBefore(missing, "/");
    const field = composerField(document.body);
    await act(async () => field.focus());
    await arrive();
    expect(document.activeElement).toBe(field);
    expect(element(".hero__title").textContent).toBe(cloudFirstMinutes.title);
    expect(suggestionTitles()).toEqual(cloudFirstStarters.map(({ title }) => title));
  },
);

it.each(["computer", "tasks"] as const)(
  "keeps what was written on the website until it knows where it is: the %s last",
  async (missing) => {
    const arrive = await mountBefore(missing, "/#job=News%20%26%20weather");
    await settle(100);
    expect(written()).toBe("");
    expect(address()).toBe("#job=News%20%26%20weather");
    await arrive();
    await until("what was written did not arrive", () => expect(written()).toBe("News & weather"));
    await until("the address kept it", () => expect(address()).toBe(""));
    expect(written()).toBe("News & weather");
  },
);

const offer = () => document.querySelector('[data-about="unsaved"]');

it("writes nothing on a computer of the person's own, and says so until it is closed", async () => {
  const arrive = await mountBefore("computer", "/#job=Send%20my%20files", { homeKind: "mac" });
  expect(address()).toBe("#job=Send%20my%20files");
  await arrive();
  expect(written()).toBe("");
  expect(address()).toBe("#job=Send%20my%20files");
  expect(offer()?.textContent).toContain("Send my files");
  await click(element('[data-about="unsaved"] .composer-notice__close'));
  await until("the address kept it", () => expect(address()).toBe(""));
  expect(offer()).toBeNull();
  expect(written()).toBe("");
});

it("adds a link's words on a computer of the person's own once they say so, and sends nothing", async () => {
  const arrive = await mountBefore("computer", "/#job=Send%20my%20files", { homeKind: "mac" });
  await write(composerField(document.body), "Already writing");
  await arrive();
  const create = watchStarts();
  await click(element('[data-about="unsaved"] .btn'));
  await until("the words were not added", () =>
    expect(written()).toBe("Already writing\n\nSend my files"),
  );
  await until("the address kept it", () => expect(address()).toBe(""));
  expect(offer()).toBeNull();
  expect(create).not.toHaveBeenCalled();
});

it("leaves it in the address while no draft can be saved, so that a reload brings it again", async () => {
  const refuse = vi.spyOn(composerDrafts, "transaction").mockRejectedValue(new Error("no room"));
  await mountOnCloud("first-run", "/#job=News%20%26%20weather");
  await settle(100);
  expect(address()).toBe("#job=News%20%26%20weather");
  expect(element('[data-about="unsaved"]').textContent).toContain("link");
  refuse.mockRestore();
  act(() => root?.unmount());
  await mountOnCloud("first-run", `/${address()}`);
  await until("what was written did not arrive", () => expect(written()).toBe("News & weather"));
  await until("the address kept it", () => expect(address()).toBe(""));
});

it("fills the first task with what was written on the website, and sends nothing", async () => {
  await mountOnCloud("first-run", "/#job=News%20%26%20weather");
  const create = watchStarts();
  await until("what was written did not arrive", () =>
    expect(composerText(composerField(document.body))).toBe("News & weather"),
  );
  expect(create).not.toHaveBeenCalled();
});

it("shows the ordinary first-task prompt when switching away from a guest computer", async () => {
  await mount("/", {
    mock: { world: "first-run" },
    hostClient: (source) => {
      const snapshot = source.getSnapshot();
      vi.spyOn(source, "getSnapshot").mockReturnValue({
        ...snapshot,
        executionPreferences: { ...snapshot.executionPreferences, history: [] },
        environments: snapshot.environments.map((env) => ({
          ...env,
          ...(env.kind === "main"
            ? { managedWorkspace: true as const, ownKeyOnly: true as const }
            : {}),
          harnessCatalogs: [],
        })),
        harnesses: [],
      });
      return source;
    },
  });
  const guestLink = '.composer__footer a[href="/settings/ai"]';
  await until("the guest did not get the key option", () =>
    expect(document.querySelector(guestLink)).not.toBeNull(),
  );
  expect(document.body.textContent).not.toContain("Connect an AI account");
  await click(element('button[aria-label^="Computer:"]'));
  await click(element('[role="menuitemradio"][aria-checked="false"]:not([aria-disabled="true"])'));
  await until("the other computer lost its normal setup prompt", () => {
    expect(document.body.textContent).toContain("Connect an AI account");
    expect(document.querySelector(guestLink)).toBeNull();
  });
});

it("keeps the first task written while its person visits Settings for a plan or key", async () => {
  await mountOnCloud("first-run", "/#job=News%20%26%20weather", true);
  const create = watchStarts();
  const draft = () => expect(composerText(composerField(document.body))).toBe("News & weather");
  await until("what was written did not arrive", draft);
  const add = element<HTMLAnchorElement>('.composer__footer a[href="/settings/ai"]');
  expect(add.textContent).toBe("Sign in with your plan or add an API key");
  expect(add.parentElement?.textContent).not.toContain("Wait here");
  expect(document.body.textContent).not.toContain("Connect an AI account");
  expect(document.querySelector(".composer__footer .exec-controls")).toBeNull();
  expect(element<HTMLButtonElement>('button[aria-label="Start task"]').disabled).toBe(true);
  await click(add);
  await until("AI settings did not open", () => expect(visited.at(-1)?.path).toBe("/settings/ai"));
  await act(async () => vi.dynamicImportSettled());
  await act(async () => goTo!(-1));
  await until("the task did not wait for its person", draft);
  expect(create).not.toHaveBeenCalled();
});

it("adds what was written on the website below what is already written here", async () => {
  const arrive = await mountBefore("computer", "/#job=Rank%20the%20leads");
  await write(composerField(document.body), "Already writing");
  await arrive();
  await until("what was written did not arrive", () =>
    expect(written()).toBe("Already writing\n\nRank the leads"),
  );
  await until("the address kept it", () => expect(address()).toBe(""));
  act(() => root?.unmount());
  await mountOnCloud("first-run");
  await until("it was not saved", () =>
    expect(written()).toBe("Already writing\n\nRank the leads"),
  );
});

function homeKey() {
  const { deploymentId, user } = client.getSnapshot();
  const key = composerDraftKeyFor(deploymentId, user?.id, { kind: "task", draftId: homeDraftId });
  if (!key) throw new Error("Missing draft key");
  return key;
}

async function editAfterSendElsewhere() {
  const key = homeKey();
  const editor = composerField(document.body);
  await write(editor, "Existing task");
  const other = createComposerDraftStore(() => localStorage);
  await until("draft was not saved", () => expect(other.read(key)?.text).toBe("Existing task"));
  expect(other.clear(key)).toBe(true);
  act(() => composerDrafts.invalidate());
  await write(editor, "Existing task and note the date");
  await until("conflict was not shown", () =>
    expect(document.body.textContent).toContain("Save separately"),
  );
  return { editor, key, other };
}

it("keeps local edits when a starter returns after another window sent the draft", async () => {
  await mount("/", { mock: { suggestions: { setup: "done", items: [plan] } } });
  await expectSuggestions(plan.title);
  const { editor, key } = await editAfterSendElsewhere();
  await expectSuggestions(plan.title);
  await click(element(".hero__suggestion"));
  // Queue the read after the starter's transaction so its effects have time to reach the editor.
  await act(async () => {
    const saved = await composerDrafts.transaction((store) => store.read(key));
    expect(saved).toBeNull();
  });
  expect(composerField(document.body)).toBe(editor);
  expect(written()).toBe("Existing task and note the date");
  expect(document.body.textContent).toContain("Save separately");
});

it("keeps local edits and the link when another window sent the open draft", async () => {
  await mountOnCloud("seeded", "/#job=Write%20report");
  const { editor, key, other } = await editAfterSendElsewhere();
  const add = () =>
    [...document.querySelectorAll('[data-about="unsaved"] .btn')].find(
      (button) => button.textContent === "Add to message",
    );
  await click(add()!);
  await until("link failure was not shown", () =>
    expect(add()?.closest(".composer-notice")?.textContent).toContain("It couldn’t be added"),
  );
  expect(written()).toBe("Existing task and note the date");
  expect(composerField(document.body)).toBe(editor);
  expect(other.read(key)).toBeNull();
  expect(address()).toBe("#job=Write%20report");
});

it.each([
  ["Check the prices", "Check the prices\n\nDraft mail"],
  ["Draft mail", "Draft mail"],
  ["Intro\n\nDraft mail", "Intro\n\nDraft mail"],
])("keeps the link when another window saves %s while tasks load", async (text, afterReload) => {
  const arrive = await mountBefore("tasks", "/#job=Draft%20mail");
  const key = homeKey();
  const other = createComposerDraftStore(() => localStorage);
  expect(other.update(key, { text })).toBe(true);
  act(() => composerDrafts.invalidate());
  await arrive();
  await until("nothing was said", () => expect(offer()?.textContent).toContain("Add to message"));
  expect(written()).toBe("");
  expect(other.read(key)?.text).toBe(text);
  expect(address()).toBe("#job=Draft%20mail");
  act(() => root?.unmount());
  await mountOnCloud("first-run", `/${address()}`);
  await until("the address kept it", () => expect(address()).toBe(""));
  expect(written()).toBe(afterReload);
  expect(offer()).toBeNull();
});

it("keeps a staged file when adding the link to the open draft", async () => {
  const arrive = await mountBefore("tasks", "/#job=Draft%20mail");
  const key = homeKey();
  const files = [{ mediaType: "text/plain", name: "notes.txt", part: null, sizeBytes: 1 }];
  await act(async () => {
    await composerDrafts.update(key, { files });
  });
  await arrive();
  await until("the address kept it", () => expect(address()).toBe(""));
  expect(written()).toBe("Draft mail");
  expect(composerDrafts.read(key)?.files).toEqual(files);
});

it("recognizes a draft that is already saved when the same link opens twice", async () => {
  const path = "/#job=Rank%20the%20leads";
  await mountOnCloud("first-run", path);
  await until("first draft", () => expect(written()).toBe("Rank the leads"));
  act(() => root?.unmount());
  await mountOnCloud("first-run", path);
  await until("second window", () => expect(address()).toBe(""));
  expect(written()).toBe("Rank the leads");
  expect(offer()).toBeNull();
});

it("writes nothing from an address once there are tasks, and says so", async () => {
  await mountOnCloud("seeded", "/#job=Send%20my%20files%20away");
  await settle();
  expect(written()).not.toContain("Send my files away");
  expect(address()).toBe("#job=Send%20my%20files%20away");
  expect(offer()?.textContent).toContain("Send my files away");
});

function refuseDraftWrites() {
  onTestFinished(() => composerDrafts.clearAll());
  const storage = localStorage;
  const refused = vi.fn();
  vi.stubGlobal("localStorage", {
    get length() {
      return storage.length;
    },
    getItem: storage.getItem.bind(storage),
    key: storage.key.bind(storage),
    removeItem: storage.removeItem.bind(storage),
    setItem(key: string, value: string) {
      if (key.startsWith("opensteer:composer-draft:")) {
        refused();
        throw new DOMException("No room", "QuotaExceededError");
      }
      storage.setItem(key, value);
    },
  });
  return () => {
    vi.stubGlobal("localStorage", storage);
    expect(refused).toHaveBeenCalled();
  };
}

it("keeps the link for reload while saving is unavailable, without offering it twice", async () => {
  const path = "/#job=Make%20a%20list";
  const arrive = await mountBefore("computer", path);
  const restore = refuseDraftWrites();
  try {
    await arrive();
    await until("draft did not arrive", () => expect(written()).toBe("Make a list"));
    expect(address()).toBe(path.slice(1));
    await arrive(({ identityConfig }) => ({
      identityConfig: { ...identityConfig!, homeKind: "mac" },
    }));
    expect(written()).toBe("Make a list");
    expect(address()).toBe(path.slice(1));
    // The in-memory draft and the link offer share the same notice category.
    const notices = document.querySelectorAll('[data-about="unsaved"]');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.textContent).toContain("This draft is not being saved.");
    expect(notices[0]?.textContent).not.toContain("Add to message");
  } finally {
    restore();
  }
});

it("keeps the editor when adding to an open draft held in memory", async () => {
  const arrive = await mountBefore("computer", "/#job=Make%20a%20list");
  const editor = composerField(document.body);
  await write(editor, "First");
  const restore = refuseDraftWrites();
  try {
    await arrive();
    await until("draft did not arrive", () => expect(written()).toBe("First\n\nMake a list"));
    expect(composerField(document.body)).toBe(editor);
    expect(address()).toBe("#job=Make%20a%20list");
  } finally {
    restore();
  }
  await write(editor, "First, make a list");
  await until("the address kept the saved draft", () => expect(address()).toBe(""));
  expect(written()).toBe("First, make a list");
});

it("leaves Home empty on Back after a draft can be saved and sent", async () => {
  const arrive = await mountBefore("computer", "/#job=Make%20a%20list", { world: "seeded" });
  await arrive();
  const restore = refuseDraftWrites();
  try {
    await click(element('[data-about="unsaved"] .btn'));
    await until("draft did not arrive", () => expect(written()).toBe("Make a list"));
    expect(address()).toBe("#job=Make%20a%20list");
  } finally {
    restore();
  }
  const create = watchStarts();
  await write(composerField(document.body), "Make a list today");
  await click(element(".composer__send"));
  await until("the task did not start", () => {
    expect(create).toHaveBeenCalledOnce();
    expect(visited.at(-1)?.path).toMatch(/^\/tasks\//u);
  });
  await act(async () => goTo!(-1));
  await settle(100);
  expect(visited.at(-1)?.path).toBe("/");
  expect(address()).toBe("");
  expect(offer()).toBeNull();
  expect(written()).toBe("");
});

it("starts a task whose Enter came before the AI accounts were read", async () => {
  const arrive = await mountBefore("accounts", "/", { homeKind: "mac", world: "seeded" });
  const main = client.getSnapshot().environments.find((env) => env.kind === "main")!;
  const catalog = main.harnessCatalogs.find(({ status }) => status === "ready")!;
  const { modelId, providerId } = catalog.models[0]!;
  await act(async () => {
    await client.rememberExecution({
      selection: ExecutionSelectionSchema.parse({
        environmentId: main.id,
        harnessInstanceId: catalog.harnessInstanceId,
        modelSelection: { modelId, providerId, options: {} },
      }),
    });
  });
  const create = watchStarts();
  const field = await until("composer field never appeared", () => composerField(document.body));
  await write(field, "Pressed early");
  // Its AI is named already, so nothing says that it is too soon.
  const ai = element('[aria-label^="Agent and model:"]');
  expect(ai.getAttribute("aria-label")).toContain("(getting ready)");
  const enter = () =>
    act(async () => {
      composerField(document.body).dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
      );
    });
  await enter();
  await settle();
  expect(create).not.toHaveBeenCalled();
  expect(composerText(composerField(document.body)).trim()).toBe("Pressed early");
  await arrive();
  await until("the task was never started", () => expect(create).toHaveBeenCalledOnce());
  await settle();
  expect(create).toHaveBeenCalledOnce();
});
