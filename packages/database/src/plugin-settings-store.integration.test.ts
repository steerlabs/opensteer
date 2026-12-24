import { expect } from "vitest";
import { PluginSettingsStore, type AgentHomeSkillInventory } from "./plugin-settings-store.js";
import { describeStore } from "./store.integration.test-support.js";

const inventory: AgentHomeSkillInventory = {
  observedAt: new Date().toISOString(),
  scanStatus: "complete",
  stale: false,
  skills: [{ fullName: "notes", description: "Local notes", digest: "a".repeat(64) }],
};
const off = {
  type: "skill.enabled.set",
  name: "notes",
  enabled: false,
  expectedRevision: 0,
  idempotencyKey: "off",
} as const;

describeStore("skills in Agent home", (test) => {
  test("keeps Off durable, replays its receipt and rejects stale or changed retries", async ({
    storeFixture: f,
  }) => {
    const { userId: owner } = await f.createRunFixture("settings-revision");
    const settings = new PluginSettingsStore(f.database, async () => inventory);
    const saved = await settings.setEnabled(owner, off);
    expect(saved).toEqual({ type: "skill.enabled.set", enabled: false, revision: 1 });
    expect(await settings.setEnabled(owner, off)).toEqual(saved);
    expect(await settings.skills(owner)).toEqual([
      { name: "notes", description: "Local notes", enabled: false, revision: 1 },
    ]);
    expect(await settings.skillPolicy(owner)).toEqual({
      revision: 1,
      disabledFullNames: ["notes"],
    });
    for (const changed of [
      { ...off, enabled: true },
      { ...off, enabled: true, idempotencyKey: "stale" },
    ])
      await expect(settings.setEnabled(owner, changed)).rejects.toMatchObject({ code: "conflict" });
    await settings.setEnabled(owner, {
      ...off,
      enabled: true,
      expectedRevision: 1,
      idempotencyKey: "on",
    });
    expect(await settings.skillPolicy(owner)).toEqual({ revision: 2, disabledFullNames: [] });
  });

  test("answers only for a skill that is there, and only to the Home's owner", async ({
    storeFixture: f,
  }) => {
    const { userId: owner } = await f.createRunFixture("settings-skills");
    const settings = new PluginSettingsStore(f.database, async () => inventory);
    await expect(settings.setEnabled(owner, { ...off, name: "gone" })).rejects.toMatchObject({
      code: "not_found",
    });
    const outsider = await f.store.createUser("Other person");
    await expect(settings.skills(outsider)).rejects.toMatchObject({ code: "forbidden" });
    await expect(settings.setEnabled(outsider, off)).rejects.toMatchObject({ code: "forbidden" });
  });
});
