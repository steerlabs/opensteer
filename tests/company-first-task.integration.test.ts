import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { startPersonalRuntime } from "../apps/host/src/runtime/personal-startup.test-support.js";
import { buildTestWeb } from "../apps/host/src/runtime/web-distribution.test-support.js";
import { createId } from "../packages/core/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { CodexHarnessDriver } from "../packages/harness-codex/src/index.js";
import { HarnessRegistry } from "../packages/harness/src/index.js";
import {
  ann,
  answerInBrowser,
  followCompanyLink,
  openCompany,
  openPerson,
  picture,
} from "./company-web.test-support.js";

/**
 * The first task of a person who just joined, in the web app: real Home, Runner and Codex driver
 * with a scripted app server. Nothing is chosen, so it runs on what the company gave, as far as
 * the company lets it.
 */
it(
  "runs the first task on the company's account, in the mode the company leaves",
  { timeout: 300_000 },
  async () => {
    const close: (() => Promise<unknown>)[] = [];
    const waitMs = 60_000;
    try {
      const directory = await realpath(await mkdtemp(join(tmpdir(), "company-first-task-")));
      close.unshift(() => rm(directory, { recursive: true, force: true }));
      const [webDistribution, company, database] = await Promise.all([
        buildTestWeb(join(directory, "web")),
        openCompany(),
        cloneTestDatabase("host"),
      ]);
      close.unshift(() => company.close());
      close.unshift(() => database.drop());
      const account = {
        name: "Acme AI",
        engine: "codex",
        source: "openai",
        secret: "acme-ai",
        default: true,
      };
      const rules = (limits: object) => ({ name: "Acme", accounts: { ai: account }, limits });
      await company.rules(rules({ access: "auto" }));
      await company.secret(ann, "acme-ai", "sk-company");

      const engine = [
        resolve("tests/company-first-task-engine.test-support.mjs"),
        resolve("packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs"),
        "--scenario=vertical",
        "--unique-threads",
        "--unique-turns",
      ];
      const home = await ownTestDatabaseProducer(database.url, async () => {
        const runtime = await startPersonalRuntime({
          agentHome: { computerId: createId("runner"), path: join(directory, "agent-home") },
          databaseUrl: database.url,
          vertical: {
            catalogTimeoutMs: waitMs,
            databaseUrl: database.url,
            harnessInstance: {
              config: {},
              driverKind: "codex",
              sourceId: "openai",
              stateKind: "isolated",
            },
            harnesses: () => {
              const registry = new HarnessRegistry();
              registry.registerDriver(
                new CodexHarnessDriver({
                  launch: { arguments: engine, executable: process.execPath },
                }),
              );
              return registry;
            },
            pluginSync: true,
            runTimeoutMs: waitMs,
          },
          webDistribution,
        });
        return { close: () => runtime.close(), runtime };
      });
      close.unshift(() => home.close());
      const { runtime } = home;
      const { store } = runtime.host;
      const runs = () =>
        store.database.selectFrom("runs").selectAll().orderBy("createdAt").execute();
      const finished = async (count: number) => {
        await vi.waitFor(
          async () => {
            const all = await runs();
            expect(all).toHaveLength(count);
            expect(all.at(-1)?.status).toBe("completed");
          },
          { interval: 200, timeout: waitMs },
        );
        return (await runs()).at(-1)!;
      };
      /** A new task from another app; `execution` is left out where nothing is chosen. */
      const start = async (text: string, execution?: object) => {
        const answer = await runtime.api["commands.dispatch"]({
          type: "thread.start",
          idempotencyKey: crypto.randomUUID(),
          content: [{ type: "text", text }],
          ...(execution ? { execution } : {}),
        } as never);
        if (!answer.ok || answer.data.type !== "thread.start")
          throw new Error(`Not started: ${JSON.stringify(answer)}`);
        return answer.data.thread.id;
      };

      const { context, errors, page } = await openPerson(
        close,
        runtime.hostOrigin,
        runtime.sessionCookie,
      );
      const button = (name: string | RegExp) =>
        page.getByRole("button", { name, exact: typeof name === "string" });
      const composerAi = page.locator("button", { hasText: "GPT-5.6 Sol" }).first();
      const picker = page.locator(".execution-menu, [role=dialog]").last();
      /** The composer of a new task, and what its AI menu says of account and access. */
      const composer = async (stop: string) => {
        await page.goto("/");
        await composerAi.waitFor();
        await expect.poll(() => composerAi.innerText()).toContain("GPT-5.6 Sol");
        const shown = await composerAi.innerText();
        const open = page.getByText("Manage accounts");
        // Its button closes it too, and a pick just made may still be closing it.
        await expect
          .poll(async () => {
            if (!(await open.isVisible())) await composerAi.click();
            await page.waitForTimeout(300);
            return open.isVisible();
          })
          .toBe(true);
        const runsOn = await page
          .getByRole("button", { name: /^(Full access|Auto)\b/u })
          .innerText();
        await page.getByRole("button", { name: /^(Full access|Auto)\b/u }).click();
        await page.getByText("This conversation").waitFor();
        await picture(page, stop);
        const menu = await picker.innerText();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        return { menu, runsOn, shown };
      };
      const send = async (text: string) => {
        await page.goto("/");
        await page.getByRole("textbox", { name: /Ask|Message/u }).fill(text);
        await composerAi.waitFor();
        await page.keyboard.press("Enter");
        await page.waitForURL(/\/tasks\//u);
      };

      // The person joins, and the company's account arrives.
      await followCompanyLink(page, company.url);
      await answerInBrowser(context, company, () => button(/^Continue to/u).click(), "yes");
      await page.getByText("Ready", { exact: true }).waitFor({ timeout: waitMs });
      await picture(page, "account-ready");
      const own = runtime.harnessInstanceId;
      const given = (await store.listHarnessInstances()).find(({ providedBy }) => providedBy)!.id;

      // The first task. Nothing was ever chosen: the composer says what the Home then does.
      const first = await composer("first-task");
      expect(first.shown).toContain("Auto");
      expect(first.runsOn).toBe("Auto · Acme AI");
      expect(first.menu).toMatch(/Full access\s+Not allowed by Acme\./u);
      await send("The first task");
      expect(await finished(1)).toMatchObject({ accessMode: "auto", harnessInstanceId: given });
      await picture(page, "first-task-done");
      // Another app that names nothing gets the same from the Home.
      await start("From another app");
      expect(await finished(2)).toMatchObject({ accessMode: "auto", harnessInstanceId: given });

      // Then one of the person's own, which may run too: the next task stays on it.
      const modelSelection = { modelId: "gpt-5.6-sol", options: {}, providerId: "openai" };
      const older = await start("On my own account", {
        accessMode: "full-access",
        harnessInstanceId: own,
        modelSelection,
      });
      expect(await finished(3)).toMatchObject({ accessMode: "auto", harnessInstanceId: own });
      await expect
        .poll(async () => (await composer("own-choice")).runsOn, { timeout: waitMs })
        .toContain("Auto · integration@example.test");
      // That task keeps the full access it was given, and shows the mode it runs in.
      await page.goto(`/tasks/${older}`);
      await composerAi.waitFor();
      expect(await composerAi.innerText()).toContain("Auto");
      expect(await page.getByText("Not allowed by Acme.").count()).toBe(0);
      await picture(page, "older-task");

      // The company rules the person's own accounts out: that choice may not run any more.
      await company.rules(rules({ access: "auto", companyOnly: ["accounts"] }));
      await page.goto("/settings/company");
      await button("Check now").click();
      await page.getByText("Only AI accounts from Acme can be used.").waitFor();
      const only = await composer("only-company-accounts");
      expect(only.runsOn).toBe("Auto · Acme AI");
      expect(only.menu).toMatch(/integration@example\.test\s+Not allowed by Acme\./u);
      expect(only.menu).not.toContain("Try again");
      await send("After the rule");
      expect(await finished(4)).toMatchObject({ accessMode: "auto", harnessInstanceId: given });

      // They leave: their own account again, with the access their tasks have.
      await page.goto("/settings/company");
      await button("Leave…").click();
      await button("Leave").click();
      await button("Leave…").waitFor({ state: "detached" });
      // The company's account is gone, so what they chose themselves is their last choice again.
      const after = await composer("after-leaving");
      expect(after.runsOn).toBe("Full access · integration@example.test");
      expect(after.menu).not.toContain("Acme");
      await send("On my own again");
      expect(await finished(5)).toMatchObject({
        accessMode: "full-access",
        harnessInstanceId: own,
      });
      expect(errors).toEqual([]);
    } finally {
      for (const step of close) await step();
    }
  },
);
