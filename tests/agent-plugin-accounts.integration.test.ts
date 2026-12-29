import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AgentGrantSchema,
  hiddenTargetMessage,
  type RequestId,
} from "../packages/core/src/index.js";
import { AgentConnectionStore } from "../packages/database/src/index.js";
import { callMcpTool } from "../apps/host/src/mcp/call-tool.test-support.js";
import { chooseAccess } from "../apps/host/src/mcp/device-things.test-support.js";
import { pluginAsksFirst, programAsksFirst } from "../apps/host/src/plugins/plugin-decision.js";
import {
  pluginListedOnceAllowed,
  pluginNotListed,
} from "../apps/host/src/plugins/target-blocked.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import {
  callAndWait,
  connectAgent,
} from "../apps/host/src/runtime/connected-agent.test-support.js";
import { integrationGateway } from "../apps/host/src/runtime/computer-apps.test-support.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  startMachineAccessWireHost,
  waitForValue,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";

const url = process.env.OPENSTEER_TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
type Access = "read" | "read-write";

/**
 * A catalog plugin with three linked accounts on a real Home, whose person has limited nothing: no
 * rule names any of them. `named.read` and `named.write` take one as published plugins do, with
 * `accountRouter`, and answer with the one they ran for; `list` and `writeAny` name none and
 * answer with those their call may use.
 */
// Needs the PostgreSQL that `pnpm test:integration` provides.
(url ? describe : describe.skip)(
  "an agent given some of a plugin's accounts",
  { timeout: 120_000 },
  () => {
    beforeAll(async () => {
      database = await createMachineAccessDatabase(url!);
    }, 120_000);
    afterAll(async () => database.drop(), 120_000);
    let mailboxes: Awaited<ReturnType<typeof openMailboxes>>;
    const closers: (() => Promise<unknown>)[] = [];
    const keep = <T extends { close(): Promise<unknown> }>(value: T): T => {
      closers.push(() => value.close());
      return value;
    };
    beforeAll(async () => {
      mailboxes = await openMailboxes(keep);
    }, 120_000);
    afterAll(async () => {
      for (const close of closers.reverse()) await close().catch(() => undefined);
    }, 60_000);
    // Clears what a test chose: a saved rule is what these are about not having.
    afterEach(async () => {
      mailboxes.prepareAgain();
      await mailboxes.ruleAll("allow");
      for (const accountId of [mailboxes.work, mailboxes.personal, mailboxes.shared])
        await mailboxes.rule(accountId, null);
    });

    const notThere = {
      isError: true,
      structuredContent: { error: { message: hiddenTargetMessage } },
    };
    const answers = (...accounts: string[]) => ({
      structuredContent: { result: { execution: { value: { ok: true, value: accounts } } } },
    });

    /**
     * What a call answers once the Home has read the plugin for these accounts. A connected agent
     * reads only what is stored, and until it is there each call says just that.
     */
    const soon = <T extends object>(call: () => Promise<T>) =>
      waitForValue(async (): Promise<T | undefined> => {
        const reply = await call();
        return JSON.stringify(reply).includes(pluginNotListed.message) ? undefined : reply;
      }, 30_000);

    // These come first, while no call has run with the accounts they are about. Linking stored a
    // listing for the first account, for the first two and for all three.
    it("finds the plugin with only the account that was linked second", async () => {
      const { call, personal } = await agentWith([["personal", "read-write"]]);
      expect(await soon(() => call("named.read", named(personal)))).toMatchObject(
        answers(personal),
      );
    });

    it("finds it once a rule took an account out", async () => {
      const { call, personal, shared, work } = await agentWith(null);
      await mailboxes.rule(work, "refuse");
      expect(await soon(() => call("named.read", named(shared)))).toMatchObject(answers(shared));
      expect(await call("list", {})).toMatchObject({
        structuredContent: {
          result: {
            execution: { value: { value: expect.not.arrayContaining([work]) } },
          },
        },
      });
      expect(await call("named.read", named(personal))).toMatchObject(answers(personal));
    });

    it("finds it with the account a later edit of its grant gives", async () => {
      const { call, edit, shared, work } = await agentWith([["work", "read"]]);
      expect(await call("named.read", named(work))).toMatchObject(answers(work));
      expect(await call("named.read", named(shared))).toMatchObject(notThere);
      await edit([
        ["work", "read"],
        ["shared", "read"],
      ]);
      for (const accountId of [shared, work])
        expect(await soon(() => call("named.read", named(accountId)))).toMatchObject(
          answers(accountId),
        );
    });

    it("says that a plugin could not be read, and finds the others meanwhile", async () => {
      const { host } = mailboxes;
      const [index, ...rest] = pluginFixtureFiles(1).toReversed();
      const broken = await mailboxes.install("Unreadable", [
        ...rest,
        {
          ...index!,
          content: index!.content
            .replace(
              "{ tools: router({",
              `async () => { throw new Error("private words"); return { tools: router({`,
            )
            .replace("}) });", "}) }; });"),
        },
      ]);
      const plugin = (pluginId: string) => ({
        kind: "plugin" as const,
        target: { kind: "installed" as const, pluginId },
        access: "read-write" as const,
      });
      const agent = keep(
        await connectAgent(
          host,
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [plugin(broken.id), plugin(mailboxes.pluginId)],
          }),
        ),
      );
      const path = `tools.${broken.slug}`;
      const found = await agent.call("discover", { id: path });
      expect(found.structuredContent).toMatchObject({
        item: { id: path, reachable: false, blocked: pluginNotListed },
        // Its skill is a file of the package, which needs no run to be read.
        items: [{ kind: "document", name: "demo" }],
      });
      const called = await agent.call("plugin_call", {
        calls: { path: `${path}.wait`, input: {} },
      });
      expect(called).toMatchObject({
        isError: true,
        structuredContent: { error: pluginNotListed },
      });
      expect(JSON.stringify([found, called])).not.toContain("private words");
      expect(
        await agent.call("plugin_call", {
          calls: { path: `tools.${mailboxes.slug}.list`, input: {} },
        }),
      ).toMatchObject({ structuredContent: { status: "completed" } });
    });

    it("reads the answer of a call for one of several accounts again", async () => {
      const { agent, call, personal } = await agentWith(both);
      const reply = await soon(() => call("named.write", named(personal)));
      expect(reply).toMatchObject(answers(personal));
      const { executionId } = reply.structuredContent as { executionId: string };
      expect(await agent.call("plugin_resume", { executionId })).toMatchObject(answers(personal));
    });

    it("names the one it was given, uses it unnamed, and finds no other", async () => {
      const { call, personal, requests, work } = await agentWith([["work", "read-write"]]);
      expect(await call("named.read", named(work))).toMatchObject(answers(work));
      expect(await call("list", {})).toMatchObject(answers(work));
      // One that is linked but not given reads as one that never was.
      for (const accountId of [personal, "acc_missing"])
        expect(await call("named.read", named(accountId))).toMatchObject(notThere);
      expect(await requests()).toBe(0);
    });

    it("runs a program over the one it was given, and asks nothing a call does not", async () => {
      const { execute, requests, work } = await agentWith([["work", "read-write"]]);
      const reply = await execute(`return {
      unnamed: await tools.mailboxes.list({}),
      named: await tools.mailboxes.named.read(${JSON.stringify(named(work))}),
    };`);
      expect(reply).not.toHaveProperty("isError", true);
      expect(programResult(reply)).toEqual({ unnamed: [work], named: [work] });
      expect(await requests()).toBe(0);
    });

    it("fails a program's call that names another account, before the tool runs", async () => {
      const { execute, personal, ran, requests, work } = await agentWith([
        ["work", "read"],
        ["personal", "read-write"],
      ]);
      const reply = await execute(`
      const attempt = (call) => call.then((used) => ({ used }), () => ({ failed: true }));
      return {
        missing: await attempt(tools.mailboxes.named.read(${JSON.stringify(named("acc_missing"))})),
        unchangeable: await attempt(tools.mailboxes.named.write(${JSON.stringify(named(work))})),
        given: await attempt(tools.mailboxes.named.write(${JSON.stringify(named(personal))})),
      };`);
      expect(programResult(reply)).toEqual({
        missing: { failed: true },
        unchangeable: { failed: true },
        given: { used: [personal] },
      });
      expect(ran()).toEqual([`write/${personal}`]);
      expect(await requests()).toBe(0);
    });

    it("changes things only through the account it may change", async () => {
      const { call, personal, work } = await agentWith([
        ["work", "read"],
        ["personal", "read-write"],
      ]);
      for (const accountId of [work, personal])
        expect(await call("named.read", named(accountId))).not.toHaveProperty("isError", true);
      expect(await call("named.write", named(personal))).toMatchObject(answers(personal));
      expect(await call("named.write", named(work))).toMatchObject({ isError: true });
      expect(await call("writeAny", {})).toMatchObject(answers(personal));
    });

    it("reaches both with the whole plugin", async () => {
      const { call, personal, work } = await agentWith(null);
      for (const tool of ["list", "writeAny"])
        expect(await call(tool, {})).toMatchObject({
          structuredContent: {
            result: {
              execution: { value: { value: expect.arrayContaining([work, personal]) } },
            },
          },
        });
      for (const accountId of [work, personal])
        for (const tool of ["named.read", "named.write"])
          expect(await call(tool, named(accountId))).toMatchObject(answers(accountId));
    });

    it("follows what the person refuses and allows from the next call", async () => {
      const { call, personal, requests, work } = await agentWith(both);
      await mailboxes.rule(personal, "refuse");
      expect(await call("named.read", named(personal))).toMatchObject({ isError: true });
      expect(await call("named.read", named(work))).toMatchObject(answers(work));
      await mailboxes.rule(personal, "allow");
      expect(await call("named.read", named(personal))).toMatchObject(answers(personal));
      expect(await requests()).toBe(0);
    });

    const asksFirst = {
      "its account": () => mailboxes.rule(mailboxes.work, "ask"),
      "the whole plugin": () => mailboxes.ruleAll("ask"),
    };
    it.each([
      ["its account", "named.read"],
      ["its account", "list"],
      ["the whole plugin", "named.read"],
      ["the whole plugin", "list"],
    ] as const)(
      "lists the only account it was given where %s asks first, and %s asks for it, then runs",
      async (asking, tool) => {
        const { agent, answer, asked, discover, path, ran, work } = await agentWith([
          ["work", "read-write"],
        ]);
        await asksFirst[asking]();
        await discover();
        const looked = await mailboxes.prepareNothing();
        const { item, items } = await discover();
        expect(item.accounts).toEqual([
          {
            accountId: work,
            requirement: "service",
            access: "read-write",
            blocked: pluginAsksFirst,
          },
        ]);
        const tools = items.filter(({ kind }) => kind === "tool");
        expect(tools.map(({ id }) => id)).toContain(`${path}.${tool}`);
        for (const { blocked } of tools) expect(blocked).toEqual(pluginAsksFirst);

        // One that takes an account by name gets it, and the other names none.
        const args = {
          calls: { path: `${path}.${tool}`, input: tool === "list" ? {} : named(work) },
        };
        const pending = (await agent.call("plugin_call", args)).structuredContent;
        const request = await asked();
        expect(pending).toMatchObject({
          status: "pending",
          phase: "access",
          requestId: request.id,
          operationId: expect.any(String),
          next: expect.stringContaining(`/?ask=${request.id}`),
        });
        expect(request.command).toMatchObject({
          type: "access.set",
          command: {
            change: {
              kind: "plugin",
              source: { kind: "account", accountId: work },
              rule: "allow",
            },
          },
        });
        // Neither looking nor the call ran the plugin with it before the yes.
        expect(ran()).toEqual([]);
        expect(looked()).toEqual([]);
        await answer(request.id, "allow");
        const result = await agent.call("plugin_call", {
          ...args,
          operationId: pending!.operationId,
        });
        expect(result).toMatchObject(answers(work));
      },
    );

    it("uses the one it may, asks for the other, and takes Not now and No for an answer", async () => {
      const { answer, asked, call, discover, personal, ran, requests, work } =
        await agentWith(both);
      await mailboxes.rule(personal, "ask");
      const { item, items } = await discover();
      expect(item.accounts).toHaveLength(2);
      expect(item.accounts).toEqual(
        expect.arrayContaining([
          { accountId: work, requirement: "service", access: "read-write" },
          expect.objectContaining({ accountId: personal, blocked: pluginAsksFirst }),
        ]),
      );
      expect(items.find(({ id }) => id.endsWith("named.read"))).not.toHaveProperty("blocked");
      expect(await call("named.read", named(work))).toMatchObject(answers(work));
      expect(await call("list", {})).toMatchObject(answers(work));
      expect(await requests()).toBe(0);

      const later = call("named.write", named(personal));
      await answer((await asked()).id, "deny");
      expect(await later).toMatchObject({ isError: true });
      expect(JSON.stringify(await later)).toContain("The person declined.");

      const never = call("named.write", named(personal));
      await asked();
      await mailboxes.rule(personal, "refuse");
      expect(await never).toMatchObject({ isError: true });
      expect(await requests()).toBe(0);
      expect(ran()).toEqual([`read/${work}`]);
    });

    it("has a call that names none of several name one, and tells which there are", async () => {
      const { call, execute, personal, ran, requests, work } = await agentWith(both);
      for (const accountId of [work, personal]) await mailboxes.rule(accountId, "ask");
      for (const reply of [
        await soon(() => call("named.read", { input: {} })),
        await execute(`return await tools.mailboxes.named.read({ input: {} });`),
      ]) {
        const told = JSON.stringify(reply);
        expect(told).toContain("Name one linked account with accountId.");
        for (const accountId of [work, personal]) expect(told).toContain(accountId);
      }
      // A program starts, since it may need none, and its call that names one is told of it.
      const program = await execute(`return {
        unnamed: await tools.mailboxes.list({}),
        named: await tools.mailboxes.named.read(${JSON.stringify(named(personal))})
          .catch((error) => error.message),
      };`);
      expect(programResult(program)).toEqual({
        unnamed: [],
        named: expect.stringContaining(programAsksFirst.next!),
      });
      // One that takes no account by name runs without them, as with none linked.
      expect(await call("list", {})).toMatchObject(answers());
      expect(ran()).toEqual([]);
      expect(await requests()).toBe(0);
    });

    it.each(["its account", "the whole plugin"] as const)(
      "asks for the only account before a program starts where %s asks first",
      async (asking) => {
        const { answer, asked, execute, ran, requests, work } = await agentWith([
          ["work", "read-write"],
        ]);
        await asksFirst[asking]();
        const program = `return { used: await tools.mailboxes.named.read(${JSON.stringify(named(work))}) };`;
        const asksForWork = async () => {
          const request = await asked();
          expect(request.command).toMatchObject({
            command: { change: { source: { kind: "account", accountId: work }, rule: "allow" } },
          });
          expect(ran()).toEqual([]);
          return request.id;
        };
        const declined = execute(program);
        await answer(await asksForWork(), "deny");
        expect(await declined).toMatchObject({ isError: true });
        expect(JSON.stringify(await declined)).toContain("The person declined.");
        expect(ran()).toEqual([]);

        const allowed = execute(program);
        await answer(await asksForWork(), "allow");
        expect(programResult(await allowed)).toEqual({ used: [work] });
        expect(ran()).toEqual([`read/${work}`]);
        expect(await requests()).toBe(0);
      },
    );

    it("waits for the other account before running either call in a batch", async () => {
      const { agent, answer, asked, path, personal, ran, requests, work } = await agentWith(both);
      await mailboxes.rule(personal, "ask");
      const result = await agent.call("plugin_call", {
        calls: [work, personal].map((id) => ({ path: `${path}.named.read`, input: named(id) })),
      });
      expect(result.structuredContent).toMatchObject({ status: "pending", phase: "access" });
      const request = await asked();
      expect(request.command).toMatchObject({
        command: { change: { source: { kind: "account", accountId: personal } } },
      });
      expect(await requests()).toBe(1);
      expect(ran()).toEqual([]);
      await answer(request.id, "deny");
      expect(ran()).toEqual([]);
    });

    it("asks when the person changes Allow to Ask just before the listing", async () => {
      const { agent, answer, asked, path, ran, work } = await agentWith([["work", "read-write"]]);
      const plugins = mailboxes.host.runtime.plugins!;
      const { list } = plugins;
      const listing = vi.spyOn(plugins, "list").mockImplementationOnce(async (...input) => {
        await mailboxes.ruleAll("ask");
        return list(...input);
      });
      try {
        const result = await agent.call("plugin_execute", {
          namespace: path,
          code: `return await tools.mailboxes.named.read(${JSON.stringify(named(work))});`,
        });
        expect(result.structuredContent).toMatchObject({ status: "pending", phase: "access" });
        const request = await asked();
        expect(request.command).toMatchObject({
          command: { change: { source: { kind: "account", accountId: work } } },
        });
        await answer(request.id, "deny");
        expect(ran()).toEqual([]);
      } finally {
        listing.mockRestore();
      }
    });

    // Hold the result of the first or second read until the person's answer has committed.
    // A program lists the plugin. A direct call resolves its tools. Both read settings.
    async function answerDuringLookup(
      tool: "plugin_execute" | "plugin_call",
      after: 1 | 2,
      respond: () => Promise<void>,
      resume: () => Promise<Reply>,
    ) {
      let reads = 0;
      const hold = async <T>(reading: Promise<T>) => {
        const result = await reading;
        if (++reads === after) await respond();
        return result;
      };
      const plugins = mailboxes.host.runtime.plugins!;
      const { list, resolveTools } = plugins;
      const listing =
        tool === "plugin_execute"
          ? vi.spyOn(plugins, "list").mockImplementationOnce((...args) => hold(list(...args)))
          : vi
              .spyOn(plugins, "resolveTools")
              .mockImplementationOnce((...args) => hold(resolveTools(...args)));
      const store = mailboxes.host.runtime.pluginAgentSettings;
      const read = store.settings.bind(store);
      const settings = vi.spyOn(store, "settings").mockImplementation((...args) =>
        // The handler reads all settings. The engine reads by plugin.
        args.length === 1 ? hold(read(...args)) : read(...args),
      );
      try {
        const result = await resume();
        expect(reads).toBeGreaterThanOrEqual(2);
        return result;
      } finally {
        settings.mockRestore();
        listing.mockRestore();
      }
    }

    for (const tool of ["plugin_execute", "plugin_call"] as const) {
      for (const grant of ["one account", "the whole plugin"] as const) {
        it.each([
          [1, "allow"],
          [1, "deny"],
          [1, "withdraw"],
          [2, "allow"],
          [2, "deny"],
          [2, "withdraw"],
        ] as const)(
          `${tool} with ${grant} follows the person's answer after read %i (%s)`,
          async (after, decision) => {
            const whole = grant === "the whole plugin";
            const { agent, answer, asked, path, personal, ran, requests, shared, work } =
              await agentWith(whole ? null : [["work", "read-write"]]);
            await mailboxes.ruleAll("ask");
            const program = tool === "plugin_execute";
            const args = program
              ? {
                  namespace: path,
                  code: `return {
                  used: await tools.mailboxes.list({}),
                  read: await tools.mailboxes.named.read(${JSON.stringify(named(work))}),
                };`,
                }
              : {
                  calls: whole
                    ? { path: `${path}.named.read`, input: named(work) }
                    : { path: `${path}.list`, input: {} },
                };
            const pending = (await agent.call(tool, args)).structuredContent;
            expect(pending).toMatchObject({ status: "pending", phase: "access" });
            const request = await asked();
            const source =
              program && whole ? { kind: "plugin" } : { kind: "account", accountId: work };
            expect(request.command).toMatchObject({
              command: { change: { source, rule: "allow" } },
            });
            expect(ran()).toEqual([]);

            const result = await answerDuringLookup(
              tool,
              after,
              async () => {
                await answer(request.id, decision === "deny" ? "deny" : "allow");
                if (decision === "withdraw") {
                  if (program && whole) await mailboxes.ruleAll("refuse");
                  else await mailboxes.rule(work, "refuse");
                }
              },
              () => agent.call(tool, { ...args, operationId: pending!.operationId }),
            );
            if (decision !== "allow") {
              expect(result).toMatchObject({ isError: true });
              if (decision === "deny")
                expect(JSON.stringify(result)).toContain("The person declined.");
              expect(ran()).toEqual([]);
            } else if (program) {
              expect(result.structuredContent).toMatchObject({ status: "completed" });
              const { used, read } = programResult(result) as { used: string[]; read: string[] };
              expect(used.toSorted()).toEqual(whole ? [personal, shared, work].toSorted() : [work]);
              expect(read).toEqual([work]);
              expect(ran()).toEqual([`read/${work}`]);
            } else {
              expect(result).toMatchObject(answers(work));
              expect(ran()).toEqual(whole ? [`read/${work}`] : []);
            }
            expect(await requests()).toBe(0);
          },
        );
      }
    }

    it("asks for a whole plugin of several accounts before a program, unless it was given only some", async () => {
      const some = await agentWith(both);
      const all = await agentWith(null);
      await mailboxes.ruleAll("ask");
      const program = `return { used: await tools.mailboxes.list({}) };`;
      expect(await some.execute(program)).toMatchObject({
        isError: true,
        structuredContent: { error: programAsksFirst },
      });
      expect(await some.requests()).toBe(0);

      const called = all.execute(program);
      const request = await all.asked();
      expect(request.command).toMatchObject({
        command: { change: { source: { kind: "plugin" }, rule: "allow" } },
      });
      await all.answer(request.id, "allow");
      const { personal, shared, work } = mailboxes;
      const { used } = programResult(await called) as { used: string[] };
      expect(used.toSorted()).toEqual([personal, shared, work].toSorted());
    });

    it("starts a program without a question where one account may be used, and has the other's call say it asks", async () => {
      const { execute, personal, ran, requests, work } = await agentWith(both);
      await mailboxes.rule(work, "ask");
      const reply = await execute(`return {
        unnamed: await tools.mailboxes.list({}),
        allowed: await tools.mailboxes.named.read(${JSON.stringify(named(personal))}),
        asking: await tools.mailboxes.named.read(${JSON.stringify(named(work))})
          .catch((error) => error.message),
      };`);
      const { asking, ...used } = programResult(reply);
      expect(used).toEqual({ unnamed: [personal], allowed: [personal] });
      expect(asking).toContain(programAsksFirst.next);
      expect(ran()).toEqual([`read/${personal}`]);
      expect(await requests()).toBe(0);
    });

    it("tells nothing of an account it was not given, or that the person refused", async () => {
      const { agent, call, discover, execute, path, personal, requests, shared, work } =
        await agentWith([
          ["work", "read-write"],
          ["shared", "read-write"],
        ]);
      await mailboxes.rule(work, "ask");
      await mailboxes.rule(personal, "ask");
      await mailboxes.rule(shared, "refuse");
      const lists = [
        await soon(discover),
        await agent.call("discover", { id: `${path}.named.read` }),
      ];
      // Both read as one that never was, to a call and in a program.
      const same = (told: unknown, accountId: string) =>
        JSON.stringify(told)
          .replaceAll(accountId, "ID")
          .replaceAll(/[a-z]+_?[0-9a-f-]{16,}/gu, "");
      const called = async (accountId: string) => {
        const reply = await call("named.read", named(accountId));
        expect(reply).toMatchObject(notThere);
        return same((reply.structuredContent as { error?: unknown }).error, accountId);
      };
      const program = async (accountId: string) =>
        same(
          programResult(
            await execute(`return await tools.mailboxes.named.read(${JSON.stringify(named(accountId))})
              .then(() => "ran", (error) => ({ told: error.message }));`),
          ),
          accountId,
        );
      expect(await called(personal)).toBe(await called("acc_missing"));
      // One account that may be used, so that no question comes before the program.
      await mailboxes.rule(work, "allow");
      expect(await program(personal)).toBe(await program("acc_missing"));
      for (const hidden of [personal, shared]) expect(JSON.stringify(lists)).not.toContain(hidden);
      expect(await requests()).toBe(0);
    });

    it("lists it to the person's own task without running it, and asks in the middle of a program", async () => {
      const { answer, asked, path, personal, ran, shared, slug, work } = await agentWith(null);
      const { caller, host } = mailboxes;
      await mailboxes.rule(personal, "ask");
      const run = await dispatchCallerRun(host, caller, { key: "own", title: "Sort the mail" });
      try {
        const own = async (name: string, args: Record<string, unknown>) =>
          (await callMcpTool(host.origin, run.toolsToken, name, args, { timeoutMs: 60_000 }))
            .structuredContent;
        const look = async () => ({
          structuredContent: {
            found: await own("plugin_search", { namespace: slug }),
            described: await own("plugin_describe", { paths: [`${path}.named.read`] }),
            list: await own("opensteer_plugin_list", { pluginId: mailboxes.pluginId }),
          },
        });
        await soon(look);
        const looked = await mailboxes.prepareNothing();
        const looks = await soon(look);
        const told = JSON.stringify(looks);
        for (const accountId of [work, personal, shared]) expect(told).toContain(accountId);
        expect(looks.structuredContent.list).toMatchObject({
          plugins: [
            {
              links: expect.arrayContaining([
                expect.objectContaining({
                  account: personal,
                  label: "personal",
                  blocked: pluginAsksFirst,
                }),
              ]),
            },
          ],
        });
        expect(looked()).toEqual([]);
        const result = own("plugin_execute", {
          code: `return [
            await ${path}.named.read(${JSON.stringify(named(work))}),
            await ${path}.named.read(${JSON.stringify(named(personal))}),
          ];`,
        });
        const request = await asked();
        expect(ran()).toEqual([`read/${work}`]);
        await answer(request.id, "allow");
        expect(await result).toMatchObject({
          result: { execution: { value: [[work], [personal]] } },
        });
      } finally {
        await run.complete();
      }
    });

    it("says it is not listed yet to all who look or call before the Home prepared it, and runs nothing", async () => {
      const { caller, host, personal, pluginId, publish, rule, shared } = mailboxes;
      const looked = await mailboxes.prepareNothing();
      // The new version is listed for every account as it is published, and for no smaller set.
      await rule(shared, "ask");
      await publish();
      const published = looked().length;
      await rule(personal, "refuse");
      const { agent, asked, answer, call, execute, path, requests, slug } = await agentWith([
        ["work", "read-write"],
        ["shared", "read-write"],
      ]);
      const tool = `${path}.named.read`;
      const input = named(shared);
      const program = `return await ${tool}(${JSON.stringify(input)});`;
      const run = await dispatchCallerRun(host, caller, { key: "early", title: "Look early" });
      try {
        const own = async (name: string, args: Record<string, unknown>) =>
          JSON.stringify(
            await callMcpTool(host.origin, run.toolsToken, name, args, { timeoutMs: 60_000 }),
          );
        expect(await agent.call("discover", { id: path })).toMatchObject({
          structuredContent: { item: { pluginId, reachable: false, blocked: pluginNotListed } },
        });
        for (const reply of [
          await agent.call("discover", { id: tool }),
          await call("named.read", input),
        ])
          expect(reply).toMatchObject({
            isError: true,
            structuredContent: { error: pluginNotListed },
          });
        for (const told of [
          JSON.stringify(await execute(program)),
          await own("plugin_search", { namespace: slug }),
          await own("plugin_describe", { paths: [tool] }),
          await own("plugin_call", { calls: { path: tool, input } }),
          await own("plugin_execute", { code: program }),
        ])
          expect(told).toContain(pluginNotListed.message);
        expect(looked()).toHaveLength(published);
        expect(await requests()).toBe(0);
      } finally {
        await run.complete();
      }

      mailboxes.prepareAgain();
      const called = soon(() => call("named.read", input));
      await answer((await asked()).id, "allow");
      expect(await called).toMatchObject(answers(shared));
      // The person refused this one while a list with it was waiting to be prepared.
      expect(looked().slice(published)).not.toContain(personal);
    });

    it("runs no version an agent wrote with an account that asks first, and says so", async () => {
      // Nothing asks the person before an agent with full access publishes a version, and accounts
      // stay linked to it. Its listing could tell the agent what is in them.
      const home = await mailboxes.open("Homemade", "agent");
      const { listedFor, pluginId, personal, rule, slug, work } = home;
      for (const accountId of [work, personal]) await rule(accountId, "ask");
      const agent = keep(
        await connectAgent(
          mailboxes.host,
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "plugin",
                target: { kind: "installed", pluginId },
                access: "read-write",
              },
            ],
          }),
        ),
      );
      const before = {
        all: listedFor(work, personal).length,
        personal: listedFor(personal).length,
      };
      const run = await dispatchCallerRun(mailboxes.host, mailboxes.caller, {
        key: "homemade",
        title: "Look around",
      });
      try {
        await home.publish();
        const path = `tools.${slug}`;
        const { item, items } = (await soon(() => agent.call("discover", { id: path })))
          .structuredContent as unknown as Discovered;
        expect(item.accounts).toHaveLength(2);
        for (const { blocked } of item.accounts!) expect(blocked).toEqual(pluginListedOnceAllowed);
        // What takes no account is there. What is listed for each account is not, and says why.
        const tools = items.filter(({ kind }) => kind === "tool").map(({ id }) => id);
        expect(tools).toContain(`${path}.list`);
        expect(tools).not.toContain(`${path}.named.read`);
        expect(
          await agent.call("plugin_call", {
            calls: { path: `${path}.named.read`, input: named(work) },
          }),
        ).toMatchObject({ isError: true, structuredContent: { error: pluginListedOnceAllowed } });
        await callMcpTool(
          mailboxes.host.origin,
          run.toolsToken,
          "plugin_search",
          { namespace: slug },
          { timeoutMs: 60_000 },
        );
        expect(listedFor(work, personal)).toHaveLength(before.all);
      } finally {
        await run.complete();
      }

      // The person's yes lists it, as for the accounts of any other.
      await rule(work, "allow");
      expect(
        await soon(() =>
          agent.call("plugin_call", {
            calls: { path: `tools.${slug}.named.read`, input: named(work) },
          }),
        ),
      ).toMatchObject(answers(work));
      expect(listedFor(personal)).toHaveLength(before.personal);
    });

    // Last: an account is gone after it. Unlinking one clears all that the plugin had kept.
    it("still finds it after another account was unlinked", async () => {
      const { call, personal, shared } = await agentWith([["personal", "read-write"]]);
      expect(await soon(() => call("named.read", named(personal)))).toMatchObject(
        answers(personal),
      );
      await mailboxes.unlink(shared);
      expect(await soon(() => call("named.read", named(personal)))).toMatchObject(
        answers(personal),
      );
    });

    const both = [
      ["work", "read-write"],
      ["personal", "read-write"],
    ] as const;
    type Given = readonly (readonly ["work" | "personal" | "shared", Access])[];
    const grantOf = (accounts: Given | null) =>
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: mailboxes.pluginId },
            access: "read-write",
            ...(accounts
              ? {
                  accounts: accounts.map(([name, access]) => ({
                    accountId: mailboxes[name],
                    access,
                  })),
                }
              : {}),
          },
        ],
      });
    /** Agents of a plugin of their own, and what each finds in it and gets from it. */
    async function agentsOf(name: string) {
      const { host } = mailboxes;
      const plugin = await mailboxes.open(name, "catalog");
      const path = `tools.${plugin.slug}`;
      const agent = async (given: object | null) => {
        const connected = keep(
          await connectAgent(
            host,
            AgentGrantSchema.parse(
              given
                ? {
                    scope: "selected",
                    tasks: false,
                    resources: [
                      {
                        kind: "plugin",
                        target: { kind: "installed", pluginId: plugin.pluginId },
                        access: "read-write",
                        ...given,
                      },
                    ],
                  }
                : { scope: "everything" },
            ),
          ),
        );
        const call = (tool: string, input: object) =>
          connected.call("plugin_call", { calls: { path: `${path}.${tool}`, input } });
        /** The tools it finds that nothing keeps, and those marked as the person's own limit. */
        const finds = async () => {
          const found = await soon(() => connected.call("discover", { id: path }));
          const { items } = found.structuredContent as unknown as Discovered;
          const names = (kept: boolean) =>
            items.flatMap(({ blocked, id, kind }) =>
              kind === "tool" && !!blocked === kept ? [id.slice(path.length + 1)] : [],
            );
          return { usable: names(false).toSorted(), limited: names(true) };
        };
        const look = async (id = path) =>
          (await soon(() => connected.call("discover", { id }))) as Reply;
        const execute = (code: string) =>
          connected.call("plugin_execute", { namespace: path, code });
        return { call, execute, finds, look };
      };
      return { ...plugin, agent, path };
    }

    it("finds a plugin whose accounts are limited to named tools, with the tools they may use", async () => {
      const { agent, limit, personal, work } = await agentsOf("Limited");
      const everything = await agent(null);
      const reader = await agent({ accounts: [{ accountId: work, access: "read" }] });
      const narrowed = await agent({
        accounts: [{ accountId: work, access: "read-write", tools: ["named.read", "list"] }],
      });
      const readsNamed = await agent({ access: "read", tools: ["named.read"] });
      /** What takes no account by name runs with those its call may use, and with none at all. */
      const plain = ["list", "writeAny"];

      // Each account its own tool. The one a call names has to be the one that may.
      await limit(work, ["named.read"]);
      await limit(personal, ["named.write", "list"]);
      expect(await everything.finds()).toEqual({
        usable: ["list", "named.read", "named.write", "writeAny"],
        limited: [],
      });
      expect(await everything.call("named.read", named(work))).toMatchObject(answers(work));
      expect(await everything.call("named.write", named(personal))).toMatchObject(
        answers(personal),
      );
      for (const [tool, accountId] of [
        ["named.read", personal],
        ["named.write", work],
      ] as const)
        expect(await everything.call(tool, named(accountId))).toMatchObject({ isError: true });

      // A grant narrows further, by the account's level, by its tools or by the plugin's.
      expect(await reader.finds()).toEqual({ usable: ["list", "named.read"], limited: [] });
      expect(await narrowed.finds()).toEqual({
        usable: [...plain, "named.read"].toSorted(),
        limited: [],
      });
      expect(await readsNamed.finds()).toEqual({ usable: ["named.read"], limited: [] });
      for (const { call } of [reader, narrowed, readsNamed]) {
        expect(await call("named.read", named(work))).toMatchObject(answers(work));
        expect(await call("named.write", named(work))).toMatchObject(notThere);
      }

      // Beside one that only reads.
      await limit(work, ["named.write"]);
      await limit(personal, "readOnly");
      expect((await everything.finds()).usable).toEqual(
        [...plain, "named.read", "named.write"].toSorted(),
      );
      expect(await everything.call("named.read", named(personal))).toMatchObject(answers(personal));
      expect(await everything.call("named.write", named(work))).toMatchObject(answers(work));
      expect(await reader.finds()).toEqual({ usable: ["list"], limited: [] });

      // One that no account may use says so, and one with nothing left takes only itself away.
      await limit(work, []);
      await limit(personal, ["named.read"]);
      expect(await everything.finds()).toEqual({
        usable: [...plain, "named.read"].toSorted(),
        limited: ["named.write"],
      });
      expect(await everything.call("named.write", named(personal))).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "access_denied" } },
      });
      await limit(personal, []);
      expect(await everything.finds()).toEqual({ usable: plain, limited: [] });
    });

    it("tells an agent that may use none of its tools of none of its skills", async () => {
      const { agent, limitAll } = await agentsOf("Nothing");
      const everything = await agent(null);
      const named = await agent({ tools: ["named.read"] });
      const documents = async ({ look }: typeof named) => {
        const { items } = (await look()).structuredContent as unknown as Discovered;
        return items.flatMap(({ id, kind }) => (kind === "document" ? [id] : []));
      };
      const [skill] = await documents(named);
      expect(skill).toBeDefined();
      expect(await named.look(skill)).not.toHaveProperty("isError", true);

      // What it was given and what the person allows have nothing in common.
      await limitAll(["list"]);
      expect(await named.look()).not.toHaveProperty("isError", true);
      expect(await named.finds()).toEqual({ usable: [], limited: ["named.read"] });
      expect(await documents(named)).toEqual([]);
      expect(await named.look(skill)).toMatchObject({ isError: true });
      expect(await documents(everything)).toEqual([skill]);
    });

    it("shows a program the tools discover shows, and leaves its calls as they are", async () => {
      const { agent, limit, path, personal, work } = await agentsOf("Programs");
      await limit(work, ["named.read"]);
      await limit(personal, ["named.read"]);
      const write = `${path}.named.write`;
      const program = `
        const failed = (work) => work.then(() => null, (error) => error.message);
        const within = { query: "", namespace: ${JSON.stringify(path)}, limit: 20 };
        const [found, everywhere] = [await tools.search(within), await search(within)];
        const told = await tools.search.describe({ paths: [${JSON.stringify(write)}] });
        return {
          found: found.items.filter(({ path }) => path === ${JSON.stringify(write)}),
          everywhere: everywhere.items.filter(({ path }) => path === ${JSON.stringify(write)}),
          told: told.items,
          missing: told.missing,
          count: found.items.length + found.remaining,
          call: await failed(${write}(${JSON.stringify(named(work))})),
        };`;
      const denied = "ToolNotFound";

      // What its grant leaves out is nowhere, not even as the nearest to a name that is wrong.
      const given = await agent({ access: "read-write", tools: ["named.read", "named.write"] });
      const { call, ...seen } = programResult(await given.execute(program));
      expect(seen).toEqual({
        found: [],
        everywhere: [],
        told: [],
        missing: [{ path: write, matches: [`${path}.named.read`] }],
        count: 1,
      });
      expect(call).toContain(denied);

      // The person's own limit is told, without the tool's types.
      const limited = {
        code: "access_denied",
        message: expect.stringContaining("outside the tools"),
      };
      const { host, caller } = mailboxes;
      const task = await dispatchCallerRun(host, caller, { key: randomUUID(), title: "Look" });
      const gateway = keep(await integrationGateway(task.integrationTools));
      const everything = await agent(null);
      try {
        for (const execute of [
          everything.execute,
          (code: string) => gateway.callRaw("plugin_execute", { code }) as Promise<Reply>,
        ])
          expect(programResult(await execute(program))).toEqual({
            found: [
              expect.objectContaining({ path: write, blocked: expect.objectContaining(limited) }),
            ],
            everywhere: [
              {
                path: write,
                description: expect.stringContaining("Blocked (access_denied)"),
                signature: write,
              },
            ],
            told: [
              {
                path: write,
                description: expect.any(String),
                blocked: expect.objectContaining(limited),
              },
            ],
            missing: [],
            count: 4,
            call: expect.stringContaining(denied),
          });
      } finally {
        await task.complete();
      }
    });

    it("lists it without running it, and only with the accounts the agent may use", async () => {
      const { agent, limit, listedFor, personal, work } = await agentsOf("Looked");
      await limit(work, ["named.read"]);
      const { finds } = await agent({ accounts: [{ accountId: work, access: "read" }] });
      await finds();
      const looked = await mailboxes.prepareNothing();
      const before = listedFor(work, personal).length;
      expect(await finds()).toEqual({ usable: ["list", "named.read"], limited: [] });
      expect(looked()).toEqual([]);
      expect(listedFor(work, personal)).toHaveLength(before);
    });

    it("says that a plugin the Home runs is off, also after it updated itself", async () => {
      const { agent, publish, ruleAll } = await agentsOf("Off");
      const given = await agent({});
      const everything = await agent(null);
      const other = await agentWith(null);
      await ruleAll("refuse");
      await publish();
      const off = {
        isError: true,
        structuredContent: { error: { code: "access_denied", access: { because: "rule" } } },
      };
      for (const { call } of [given, everything]) expect(await call("list", {})).toMatchObject(off);
      // Another agent was never given it, and it was never given another plugin.
      expect(
        await other.agent.call("plugin_call", { calls: { path: "tools.off.list", input: {} } }),
      ).toMatchObject(notThere);
      // On again, only a tool it has is there.
      await ruleAll("allow");
      expect(await soon(() => given.call("list", {}))).toMatchObject({
        structuredContent: { status: "completed" },
      });
      expect(await given.call("never.there", {})).toMatchObject(notThere);
    });

    async function agentWith(accounts: Given | null) {
      const { host, personal, registry, shared, slug, work } = mailboxes;
      const agent = keep(await connectAgent(host, grantOf(accounts)));
      const path = `tools.${slug}`;
      const before = registry.requests.length;
      const waiting = () =>
        host.store.database
          .selectFrom("requests")
          .select(["id", "command"])
          .where("status", "=", "pending")
          .execute();
      return {
        agent,
        path,
        slug,
        discover: async () =>
          (await soon(() => agent.call("discover", { id: path })))
            .structuredContent as unknown as Discovered,
        /** What the person is being asked, once they are. */
        asked: () => waitForValue(async () => (await waiting())[0], 20_000),
        answer: async (requestId: RequestId, decision: "allow" | "deny") =>
          testRpcData(
            host.origin,
            "commands.dispatch",
            {
              // As the card sends it. Whatever `request.respond` carries for a command is a No.
              ...(decision === "allow"
                ? { type: "request.command.approve" }
                : {
                    type: "request.respond",
                    response: { kind: "form", answers: { decision: ["decline"] } },
                  }),
              idempotencyKey: randomUUID(),
              requestId,
              expectedRevision: (await host.store.requests.revision(requestId))!,
            },
            { headers: host.ownerHeaders },
          ),
        work,
        personal,
        shared,
        edit: (accounts: Given) =>
          new AgentConnectionStore(host.store.database).update(host.ownerId, {
            connectionId: agent.id,
            expectedRevision: 1,
            grant: grantOf(accounts),
          }),
        call: (tool: string, input: object) =>
          callAndWait(agent, "plugin_call", { calls: { path: `${path}.${tool}`, input } }),
        execute: (code: string) => callAndWait(agent, "plugin_execute", { namespace: path, code }),
        /** Every run of a tool that names its account, as `tool/account`. */
        ran: () =>
          registry.requests.slice(before).flatMap((request) => request.split("/ran/").slice(1)),
        /** How many times the person is being asked. */
        requests: async () => (await waiting()).length,
      };
    }
  },
);

type Reply = Awaited<ReturnType<Awaited<ReturnType<typeof connectAgent>>["call"]>>;
/** What discover tells of one plugin. */
interface Discovered {
  readonly item: {
    readonly accounts?: readonly { readonly accountId: string; readonly blocked?: object }[];
  };
  readonly items: readonly {
    readonly id: string;
    readonly kind: string;
    readonly blocked?: object;
  }[];
}

/** The input of a tool that names its account. */
const named = (accountId: string) => ({ accountId, input: {} });

const programResult = (reply: { readonly structuredContent?: Record<string, unknown> }) =>
  (
    reply.structuredContent as unknown as {
      result: { execution: { value: Record<string, unknown> } };
    }
  ).result.execution.value;

async function openMailboxes(keep: <T extends { close(): Promise<unknown> }>(value: T) => T) {
  const registry = keep(await pluginFixtureRegistry(undefined, pluginFixtureFiles(1)));
  const host = keep(
    await startMachineAccessWireHost(database.url, {
      manualRunner: true,
      pluginCatalog: { url: `${registry.origin}/catalog` },
      pluginEngine: {
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    }),
  );
  const caller = keep(
    await connectCallerMachine(host, {
      name: "Home Mac",
      token: host.hostingRunnerEnrollmentToken,
    }),
  );
  const service = host.runtime.plugins!;
  const owner = { caller: "personal", mode: "automatic" as const };
  const { prepareTools } = service;
  const preparing = new Set<Promise<unknown>>();
  let gate: PromiseWithResolvers<void> | undefined;
  Object.assign(service, {
    prepareTools: async (...input: Parameters<typeof prepareTools>) => {
      if (gate) await gate.promise;
      const work = prepareTools(...input);
      preparing.add(work);
      return work.finally(() => preparing.delete(work));
    },
  });
  // Each run is reported to the fixture's service, and each listing of an account's tools, so a test
  // can tell that a call never ran and that the plugin was never run with an account.
  const tool = (kind: "query" | "mutation", name: string) =>
    `${kind}({ input: object({}) }, async (ctx) => {
      await ctx.fetch("https://api.fixture.invalid/ran/${name}/" + account.id);
      return [account.id];
    })`;
  const usable = "async () => user.accounts.service.map((account) => account.id)";
  const files = pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
    file.path === "index.ts"
      ? {
          ...file,
          content: `import { accountRouter } from "apps";
${file.content.slice(0, file.content.indexOf("export default"))}
export default defineApp({ user: { accounts: { service: service.many() } } }, async ({ user, signal, fetch }) => ({
  tools: router({
    list: query({ input: object({}) }, ${usable}),
    writeAny: mutation({ input: object({}) }, ${usable}),
    named: await accountRouter(user?.accounts.service ?? [], async (account) => {
      await fetch("https://api.fixture.invalid/listed/" + account.id);
      return router({
        read: ${tool("query", "read")},
        write: ${tool("mutation", "write")},
      });
    }, { signal }),
  }),
}));`,
        }
      : file,
  );
  const home = new EngineHome(host.store.database, host.ownerId);
  const install = async (
    name: string,
    files: { path: string; content: string }[],
    options: { readonly author?: "catalog"; readonly pluginId?: string } = {},
  ) => {
    const { author, pluginId } = options;
    const installed = await service.install(
      {
        kind: "files",
        files,
        name,
        publication: await home.publication(name, pluginId),
        ...(author ? { author } : {}),
      },
      owner,
    );
    if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
    return installed.plugin;
  };
  const open = async (name: string, author: "catalog" | "agent") => {
    const by = author === "catalog" ? { author } : {};
    const { id: pluginId, slug, requirements } = await install(name, files, by);
    const slot = { plugin: pluginId, requirement: "service", scope: "user" as const };
    const linked: string[] = [];
    const link = async (label: string) => {
      const { provider } = requirements.accounts.service!;
      const account = { provider, method: "key", label, fields: { token: label } };
      const { id } = await service.createApiKeyAccount(account, owner);
      const consent = await service.reviewAccountLink(slot, owner);
      const before = registry.requests.length;
      await service.linkAccount({ ...slot, account: id, consent }, owner);
      linked.push(id);
      // Linking runs the plugin's code twice with every account: to list its tools, and right after
      // the link is there to look for webhooks. No test may take either for a look of its own.
      await waitForValue(() => {
        const listed = registry.requests.slice(before).flatMap((r) => r.split("/listed/").slice(1));
        const twice = (account: string) => listed.filter((id) => id === account).length >= 2;
        return Promise.resolve(linked.every(twice) || undefined);
      }, 20_000);
      return id as string;
    };
    const choose = (
      source: { kind: "plugin" } | { kind: "account"; accountId: string },
      rule: "allow" | "ask" | "refuse" | null,
    ) =>
      chooseAccess(host.store.database, host.ownerId, { kind: "plugin", pluginId, source, rule });
    return {
      pluginId,
      slug,
      work: await link("work"),
      personal: await link("personal"),
      unlink: (account: string) => service.unlinkAccount({ ...slot, account }, owner),
      link,
      /** Another version of it, with the same accounts. */
      publish: () =>
        install(
          name,
          files.map((file) =>
            file.path === "index.ts" ? { ...file, content: `${file.content}\n// Again.` } : file,
          ),
          { ...by, pluginId },
        ),
      rule: (accountId: string, rule: "allow" | "ask" | "refuse" | null) =>
        choose({ kind: "account", accountId }, rule),
      ruleAll: (rule: "allow" | "ask" | "refuse") => choose({ kind: "plugin" }, rule),
      /** Allows the plugin these tools alone, whichever account they use. */
      limitAll: (names: readonly string[]) =>
        chooseAccess(host.store.database, host.ownerId, {
          kind: "plugin",
          pluginId,
          source: { kind: "plugin" },
          rule: "allow",
          tools: { kind: "selected", names: [...names] },
        }),
      /** Allows an account these tools alone, or all of them for reading only. */
      limit: (accountId: string, names: readonly string[] | "readOnly") =>
        chooseAccess(host.store.database, host.ownerId, {
          kind: "plugin",
          pluginId,
          source: { kind: "account", accountId },
          rule: "allow",
          tools:
            names === "readOnly" ? { kind: "readOnly" } : { kind: "selected", names: [...names] },
        }),
      /** Each time the plugin's code was run with one of these accounts to list its tools. */
      listedFor: (...accounts: string[]) =>
        registry.requests
          .flatMap((request) => request.split("/listed/").slice(1))
          .filter((account) => accounts.includes(account)),
    };
  };
  const opened = await open("Mailboxes", "catalog");
  return {
    ...opened,
    /**
     * From now on the Home prepares no list, so whoever makes the plugin run with an account to list
     * its tools is one who looks. Gives every account it was run with since.
     */
    prepareNothing: async () => {
      gate ??= Promise.withResolvers();
      while (preparing.size) await Promise.allSettled(preparing);
      const before = registry.requests.length;
      return () =>
        registry.requests.slice(before).flatMap((request) => request.split("/listed/").slice(1));
    },
    prepareAgain: () => {
      gate?.resolve();
      gate = undefined;
    },
    host,
    caller,
    registry,
    shared: await opened.link("shared"),
    install,
    open,
  };
}
