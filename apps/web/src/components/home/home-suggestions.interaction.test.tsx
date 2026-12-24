// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  homeSetupStarter,
  homeSuggestionsKey,
  pluginDataVersion,
  readHomeSuggestions,
  type HomeSuggestion,
} from "@opensteer/client/host";
import { callPluginTool } from "@opensteer/client/plugins";
import { composerField, composerText } from "../composer-editor.test-support.js";
import { composerDraftKeyFor, composerDrafts } from "../composer-drafts.js";
import {
  click,
  client,
  deferred,
  element,
  mount,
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
