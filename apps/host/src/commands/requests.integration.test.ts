import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { commandRequestView } from "@opensteer/client/host";
import { AccessAsk } from "../access/access-ask.js";
import { connectionGrantsAsHeld, setAccessRule } from "@opensteer/database";
import type { AccessChange } from "@opensteer/protocol";
import { createHash, randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { RealtimeHub } from "@opensteer/orchestration";
import {
  agentWorkIdleMs,
  AgentConnectionIdSchema,
  createId,
  RequestIdSchema,
  isRaisedBeforeEffect,
  OpensteerError,
  raisedBeforeEffect,
  AgentGrantSchema,
  type AgentGrant,
  type AuthenticatedSession,
  type RequestResponse,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  BrowserSourceStore,
  decideBridgeIngress,
  startBridgeOwnerLink,
  admitCommand,
  agentOperationRequestLifetimeMs,
  closeAgentWork,
  CommandRequestStore,
  RequestStore,
  openAgentWork,
  stopAgent,
  pauseTriggerInTransaction,
  type DatabaseSchema,
  standingSubject,
  stillReaches,
  storedProposal,
  TriggerStore,
  commandSubject,
} from "@opensteer/database";
import {
  describeStore,
  pendingEvent,
  testRunnerDescriptor,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import {
  hostApi,
  HarnessInstanceCatalogSchema,
  type UiState,
  type UiBuild,
  type HostApiCommand,
  type HostApiServerContext,
} from "@opensteer/protocol";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { expect, vi } from "vitest";
import { commandContinuation } from "../agents/continuation-service.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { macAppTarget } from "../mcp/device-things.test-support.js";
import { addMac, installMacPlugin } from "../plugins/parts/mac-app.test-support.js";
import { personActor, type PersonActor } from "./actor.js";
import {
  agentCommandAdmission,
  agentCommandScope,
  dispatchCommand,
  type AgentCommandDoor,
} from "./dispatch.js";
import type { CommandRegistry } from "./registry.js";
import { CommandRequestService, proposerLineageKey, type ProposerLineageKey } from "./requests.js";
import { commandActivity, reconcileCommandActivity } from "./activity.js";
import type { ActionReaders } from "./personal-actions.js";
import { everyFieldCommand, sampleCommand } from "@opensteer/protocol/test-support/command-samples";
import { commandSentence } from "@opensteer/protocol/command-words";
import { commandReviewFields } from "@opensteer/protocol/command-review";

const types = Object.keys(commandTable) as CommandType[];

describeStore("command Requests at the Home", (it) => {
  async function setup(
    storeFixture: StoreFixture,
    readers: ActionReaders & { offersBrowserExits?: () => boolean } = {},
  ) {
    const f = await storeFixture.startRunFixture(`asks-${randomUUID().slice(0, 8)}`);
    const { database, store } = storeFixture;
    // Below Full access the rule puts a Home-scope change to the person; at Full access the Run
    // makes it itself (the case below `setup`'s first test).
    for (const [table, id] of [
      ["threads", f.threadId],
      ["runs", f.run.id],
    ] as const)
      await database
        .updateTable(table)
        .set({ accessMode: "auto" })
        .where("id", "=", id as never)
        .execute();
    const commandStore = new CommandRequestStore(database, store.requests);
    // A lost receipt's one later write (the Request's, or its outside attempt's) runs when the
    // test turns it, never on a clock, so no test races the machine's speed.
    const later: (() => Promise<unknown>)[] = [];
    const runLater = async () => {
      while (later.length) await later.shift()!();
    };
    const service = new CommandRequestService({
      store: commandStore,
      database,
      requests: store.requests,
      ...readers,
      later: (work) => {
        later.push(work);
      },
    });
    // Every handler the person's: what ran, and as whom.
    const ran: { actor: PersonActor; command: HostApiCommand }[] = [];
    let fail: Error | undefined;
    const registry = Object.fromEntries(
      types.map((type) => [
        type,
        {
          accepts: "person",
          run: async (actor: PersonActor, command: HostApiCommand) => {
            ran.push({ actor, command });
            if (fail) throw fail;
            return { type, harness: { name: (command as { name?: string }).name } } as never;
          },
        },
      ]),
    ) as unknown as CommandRegistry;
    // The person, signed in: the approval records the session it came from.
    const sessionId = `ses_${randomUUID()}`;
    const hour = 60 * 60_000;
    await database
      .insertInto("authSessions")
      .values({
        id: sessionId as never,
        userId: f.userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + hour),
        absoluteExpiresAt: new Date(Date.now() + hour),
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSeenAt: new Date(),
        deviceLabel: "The person's phone",
        ipAddress: null,
        userAgent: null,
      })
      .execute();
    const session = { id: sessionId, user: { id: f.userId } } as unknown as AuthenticatedSession;
    const context = {
      session,
      headers: {},
      requestId: randomUUID(),
    } as HostApiServerContext;

    const run = {
      kind: "run",
      key: `run:${f.run.id}`,
      userId: f.userId as UserId,
      accessMode: "auto",
    } as unknown as AgentCaller;
    const door = (
      _caller: AgentCaller,
      reason?: string,
      onPending?: "hold" | "notify" | "return",
    ): AgentCommandDoor => ({
      registry,
      admit: agentCommandAdmission(database),
      scope: agentCommandScope(database),
      secretDigestKey: Buffer.alloc(32, 0x33),
      propose: (_agent, command, ask, face) =>
        service.propose({
          ownerUserId: f.userId,
          command,
          ask,
          face,
          proposer: {
            kind: "run",
            name: "Claude Code",
            taskTitle: "Tidy up",
            key: `task:${f.threadId}` as ProposerLineageKey,
          },
          origin: { runId: f.run.id, threadId: f.threadId },
          callKey: (command as { idempotencyKey: string }).idempotencyKey,
          ...(reason ? { reason } : {}),
          ...(onPending ? { onPending } : {}),
        }),
    });
    const rename = (name: string, harnessInstanceId = "hin_00000000-0000-4000-8000-000000000001") =>
      ({
        type: "harness.rename",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId,
        name,
      }) as unknown as HostApiCommand;
    // The approval carries the Request and the revision the person read, never a command (D1):
    // the second argument says which proposal the test means and is not sent.
    const approve = (
      requestId: string,
      _proposal: Record<string, unknown>,
      idempotencyKey: string = randomUUID(),
    ) =>
      storeFixture.store.requests.revision(requestId as never).then((expectedRevision) =>
        service.approve(
          personActor(context),
          {
            requestId: requestId as never,
            expectedRevision: expectedRevision!,
            idempotencyKey,
          },
          (person, approved) => dispatchCommand(person, approved, { registry }, context),
          (proposal) => personActor(context, proposal),
        ),
      );
    return {
      f,
      database,
      store,
      commandStore,
      service,
      ran,
      run,
      door,
      rename,
      approve,
      context,
      registry,
      later,
      runLater,
      failWith: (error: Error) => (fail = error),
    };
  }

  async function accessFixture(storeFixture: StoreFixture) {
    const { f, run, database, store, service, registry, approve, commandStore } =
      await setup(storeFixture);
    const runner = await database
      .selectFrom("executionEnvironments")
      .select("runnerId")
      .where("id", "=", f.environmentId)
      .executeTakeFirstOrThrow();
    const deviceId = await store.requireSelfDeviceId(runner.runnerId!);
    await database
      .updateTable("devices")
      .set({ platform: "macos", name: "Studio Mac" })
      .where("id", "=", deviceId)
      .execute();
    const { pluginId } = await installMacPlugin(database, { owner: f.userId, deviceId });
    const target = { kind: "plugin", pluginId, source: { kind: "device", deviceId } } as const;
    const set = async (change: AccessChange, actor?: PersonActor, key = randomUUID().toString()) =>
      (
        await setAccessRule(
          database,
          { type: "access.set", change, idempotencyKey: key },
          {
            ownerUserId: f.userId,
            identity: {
              type: "access.set",
              idempotencyKey: key,
              request: { change },
              requestedBy: f.userId,
              authoritySource: { kind: "person" },
              ...(actor?.proposal?.readmit ? { admit: actor.proposal.readmit } : {}),
            },
            compared: actor?.proposal?.compared,
          },
        )
      ).result;
    Object.assign(registry, {
      "access.set": {
        accepts: "person",
        run: (actor: PersonActor, command: Extract<HostApiCommand, { type: "access.set" }>) =>
          set(command.change, actor, command.idempotencyKey),
      },
    });
    await set({ ...target, rule: "ask" });
    const realtime = new RealtimeHub();
    storeFixture.observePersonalCommits((head, scopes) => realtime.wake(head, scopes));
    const access = new AccessAsk(database, () => service, undefined, undefined, realtime);
    const caller = {
      ...run,
      thread: { id: f.threadId },
      claims: { runId: f.run.id },
    } as AgentCaller;
    const ask = (callKey: string) =>
      access.ask(caller, target, { callKey, reason: "Find a free hour" });
    return { access, caller, ask, approve, target, set, store, service, commandStore, f };
  }

  it("keeps the browser question short and explains signed-in access once", async ({
    storeFixture,
  }) => {
    const { access, caller, set, store, target } = await accessFixture(storeFixture);
    const browser = {
      kind: "app",
      deviceId: target.source.deviceId,
      app: { displayName: "Browser", bundleId: "com.apple.Safari", teamId: null },
    } as const;
    await set({ ...browser, rule: "ask" });
    const proposal = await access.ask(caller, browser, {
      callKey: "browser",
      reason: "Read the report",
    });
    expect(proposal?.status).toBe("pending");
    const command = (await store.requests.get(proposal!.requestId))!.command!;
    expect(command.sentence).toMatch(/^Let this task use “Browser”/u);
    expect(command.words?.lines).toEqual([
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.",
    ]);
  });

  it("asks through the command door and applies just Calendar from the phone", async ({
    storeFixture,
  }) => {
    const { ask, approve, target, store, f } = await accessFixture(storeFixture);
    const proposal = await ask("first");
    expect(proposal?.status).toBe("pending");
    expect((await store.requests.get(proposal!.requestId))?.command).toMatchObject({
      type: "access.set",
      command: { type: "access.set", change: { ...target, rule: "allow" } },
      sentence: "Let this task use “Calendar” (not from the catalog) on “Studio Mac”",
      // The question says it.
      gives: null,
      alsoCovers: [],
      fromCall: true,
      agentReason: "Find a free hour",
    });
    const connections = new AgentConnectionStore(storeFixture.database);
    const other = await connections.create({
      userId: f.userId,
      label: "Claude Code",
      clientName: "Fixture",
      accessMode: "full-access",
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(other.id, { accessHash: randomUUID() });
    // Who else it covers is part of what the person allows: more of them are read first.
    await expect(approve(proposal!.requestId, {})).rejects.toMatchObject({
      reason: "request-changed",
    });
    const shown = await store.requests.referenceForOwner({
      ownerId: f.userId,
      requestId: proposal!.requestId,
    });
    expect(shown?.request.command?.alsoCovers).toEqual(["“Claude Code”"]);
    expect(commandRequestView(shown!.request)).toMatchObject({
      sentence: "Let this task use “Calendar” (not from the catalog) on “Studio Mac”",
      lines: [],
      covers: "It also covers “Claude Code”.",
      rows: [],
    });
    expect(await approve(proposal!.requestId, {})).toMatchObject({ status: "done" });
    expect(await ask("next")).toBeNull();
  });

  // Allowed after the agent was disconnected, it closes: its approval had already begun, so the
  // Request was no longer among those that wait on the person.
  it.for(["allowed", "declined", "allowed too late"] as const)(
    "keeps a connected agent's call waiting until the person has %s it",
    async (answer, { storeFixture }) => {
      const { access, approve, target, store, service, commandStore, f } =
        await accessFixture(storeFixture);
      const { database } = storeFixture;
      const connections = new AgentConnectionStore(database);
      const { id: connectionId } = await connections.create({
        userId: f.userId,
        label: "Claude Code",
        clientName: "Fixture",
        accessMode: "full-access",
        resource: "https://home.test/mcp",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(connectionId, { accessHash: randomUUID() });
      const caller = {
        kind: "connection",
        key: `connection:${connectionId}`,
        connectionId,
        userId: f.userId,
        accessMode: "full-access",
        grant: { scope: "everything" },
        grantRevision: 1,
      } as AgentCaller;
      const abort = new AbortController();
      const call = access.ask(caller, target, {
        callKey: "held",
        hold: true,
        reason: "Find a free hour",
        signal: abort.signal,
      });
      void call.catch(() => undefined);
      try {
        const { id } = await vi.waitFor(
          () =>
            database
              .selectFrom("requests")
              .select("id")
              .where("originatingConnectionId", "=", connectionId)
              .executeTakeFirstOrThrow(),
          { timeout: 10_000 },
        );
        if (answer === "allowed") await approve(id, {});
        else if (answer === "allowed too late") {
          const begin = commandStore.beginApproval.bind(commandStore);
          commandStore.beginApproval = async (input) => {
            const begun = await begin(input);
            await connections.revoke(f.userId, connectionId);
            return begun;
          };
          // Asked of the closing commit itself: the approval's own signal, a moment earlier, can
          // cover for it in the call below.
          const told = new Set<string>();
          const close = commandStore.closeRefusedApproval.bind(commandStore);
          commandStore.closeRefusedApproval = async (requestId) => {
            const stop = storeFixture.observePersonalCommits((_head, scopes) => {
              for (const scope of scopes) told.add(scope);
            });
            await close(requestId).finally(stop);
          };
          await expect(approve(id, {})).rejects.toMatchObject({ reason: "proposer-gone" });
          expect([...told]).toContain("requests");
        } else
          await service.decline({
            requestId: id,
            expectedRevision: (await store.requests.revision(id))!,
            resolvedBy: f.userId,
            response: { kind: "external", value: { decision: "declined" } },
          });
        // Before it would read again by itself: the answer's own commit ends the wait.
        const result = await withTimeout(call, 10_000, {
          timeoutError: () => new Error("The answer never reached the waiting call"),
        });
        if (answer === "allowed") expect(result).toBeNull();
        else
          expect(result).toMatchObject({
            requestId: id,
            status: answer === "declined" ? "declined" : "cancelled",
          });
      } finally {
        abort.abort();
        await Promise.allSettled([call]);
      }
    },
  );

  it("carries on when Settings allowed it while it was being asked", async ({ storeFixture }) => {
    const { ask, target, set, service } = await accessFixture(storeFixture);
    const propose = service.propose.bind(service);
    vi.spyOn(service, "propose").mockImplementationOnce(async (input) => {
      await set({ ...target, rule: "allow" });
      return propose(input);
    });
    expect(await ask("raced")).toBeNull();
  });

  it("decides each thing by the person's rule within what an agent was given, and an ungiven thing reads as a missing one", async ({
    storeFixture,
  }) => {
    const { access, set, f } = await accessFixture(storeFixture);
    const { deviceId } = await addMac(storeFixture.database, f.runnerId, "Studio");
    const app = (name: string) => ({
      bundleId: `com.example.${name}`,
      teamId: null,
      displayName: name,
    });
    const plugin = (pluginId: string, on = deviceId) =>
      ({ kind: "plugin", pluginId, source: { kind: "device", deviceId: on } }) as const;
    const given = { kind: "app", deviceId, app: app("Given") } as const;
    const other = { kind: "app", deviceId, app: app("Other") } as const;
    const unseen = { kind: "app", deviceId, app: app("Unseen") } as const;
    const install = async (name: string) =>
      plugin(
        (
          await installMacPlugin(storeFixture.database, {
            owner: f.userId,
            deviceId,
            name,
            bundleId: `com.opensteer.plugin.${name.toLowerCase()}`,
          })
        ).pluginId,
      );
    const calendar = await install("Calendar");
    const contacts = await install("Contacts");
    const nowhere = createId("device");
    const missing = [
      { ...given, deviceId: nowhere },
      plugin(calendar.pluginId, nowhere),
      { kind: "screen", deviceId: nowhere },
    ] as const;
    await set({ kind: "device", deviceId, access: "ask" });
    for (const thing of [given, other]) await set({ ...thing, rule: "ask" });
    const connection = (grant: AgentGrant) =>
      ({
        kind: "connection",
        key: `connection:${randomUUID()}`,
        userId: f.userId,
        connectionId: createId("agentConnection"),
        accessMode: "full-access",
        grant,
        grantRevision: 1,
      }) as AgentCaller;
    const everything = connection({ scope: "everything" });
    const [held] = await connectionGrantsAsHeld(storeFixture.database, f.userId, [
      {
        scope: "selected",
        tasks: false,
        resources: [
          {
            ...macAppTarget(deviceId, "com.example.Given", "Given"),
            access: "read-write",
          },
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: calendar.pluginId, deviceId },
            access: "read",
          },
        ],
      },
    ]);
    const selected = connection(held!);
    const read = { name: "list_events", readOnly: true };
    const write = { name: "create_event", readOnly: false };
    const decide = async (
      caller: AgentCaller,
      target: Parameters<AccessAsk["decision"]>[1],
      tool?: typeof read,
    ) => {
      const { answer, because } = await access.decision(caller, target, tool);
      return `${answer}:${because}`;
    };
    for (const rule of ["allow", "ask", "refuse", "device off"] as const) {
      if (rule === "device off") await set({ kind: "device", deviceId, access: "none" });
      else for (const thing of [given, other, calendar, contacts]) await set({ ...thing, rule });
      const own = rule === "device off" ? "refuse" : rule;
      const table: [
        AgentCaller,
        Parameters<AccessAsk["decision"]>[1],
        typeof read | undefined,
        string,
      ][] = [
        [everything, given, undefined, `${own}:rule`],
        [everything, other, undefined, `${own}:rule`],
        [everything, unseen, undefined, rule === "device off" ? "refuse:rule" : "ask:rule"],
        [everything, calendar, write, `${own}:rule`],
        [everything, contacts, read, `${own}:rule`],
        [selected, given, undefined, `${own}:rule`],
        [selected, calendar, read, `${own}:rule`],
        // What it was given limits it before the person's rule is read.
        [selected, calendar, write, "refuse:agent-tools"],
        [selected, other, undefined, "refuse:not-given"],
        [selected, unseen, undefined, "refuse:not-given"],
        [selected, contacts, read, "refuse:not-given"],
        ...missing.flatMap((target) =>
          [everything, selected].map(
            (caller) => [caller, target, undefined, "refuse:not-given"] as (typeof table)[number],
          ),
        ),
      ];
      for (const [caller, target, tool, expected] of table)
        expect(
          await decide(caller, target, tool),
          JSON.stringify({
            rule,
            grant: caller === everything ? "everything" : "selected",
            target,
            tool,
          }),
        ).toBe(expected);
      // Asking about what it wasn't given answers exactly as asking about what isn't there.
      const refusal = (target: Parameters<AccessAsk["ask"]>[1]) =>
        access.ask(selected, target, { callKey: randomUUID() }).then(
          () => null,
          (error: OpensteerError) => ({ ...error, message: error.message }),
        );
      for (const [absent, ungiven] of [
        [missing[0], [other, unseen]],
        [missing[1], [contacts]],
      ] as const) {
        const answer = await refusal(absent);
        expect(answer).toMatchObject({ code: "not_found", reason: "target-unavailable" });
        expect(answer?.details).toBeUndefined();
        expect(answer).not.toHaveProperty("access");
        for (const target of ungiven)
          expect(await refusal(target), JSON.stringify({ rule, target })).toEqual(answer);
      }
    }
  });

  it("closes an ask about a device that was removed", async ({ storeFixture }) => {
    const { access, caller, target, set, store, f } = await accessFixture(storeFixture);
    const { deviceId } = await addMac(storeFixture.database, f.runnerId, "MacBook Air");
    const { pluginId } = await installMacPlugin(storeFixture.database, {
      owner: f.userId,
      deviceId,
    });
    await set({ kind: "device", deviceId, access: "ask" });
    const { requestId } = (await access.ask(
      caller,
      { ...target, pluginId, source: { kind: "device", deviceId } },
      { callKey: "there" },
    ))!;
    await store.removeDevice(deviceId, f.userId);
    expect(await store.requests.get(requestId)).toMatchObject({
      status: "cancelled",
      cancellationReason: "resource-deleted",
    });
  });

  it("Not now answers only this Run and a refusal never opens a card", async ({ storeFixture }) => {
    const { ask, target, set, store, service, f } = await accessFixture(storeFixture);
    const { requestId } = (await ask("first"))!;
    await service.decline({
      requestId,
      expectedRevision: (await store.requests.revision(requestId))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: {} },
    });
    expect(await ask("second")).toMatchObject({ status: "declined", requestId });
    await set({ ...target, rule: "refuse" });
    await expect(ask("third")).rejects.toMatchObject({
      blocked: { access: { target, because: "rule" } },
    });
    expect(
      (await store.requests.waitingOnUserPage({ userId: f.userId, limit: 10 })).requests,
    ).toEqual([]);
  });

  for (const rule of ["allow", "refuse"] as const)
    it(`settles a waiting access card on Settings ${rule} and fences the old approval`, async ({
      storeFixture,
    }) => {
      const { ask, target, set, store, approve } = await accessFixture(storeFixture);
      const { requestId } = (await ask("first"))!;
      await set({ ...target, rule });
      expect((await store.requests.get(requestId))?.status).toBe(
        rule === "allow" ? "fulfilled" : "cancelled",
      );
      await expect(approve(requestId, {})).rejects.toThrow();
      if (rule === "refuse")
        await expect(ask("again")).rejects.toMatchObject({
          blocked: { access: { because: "rule" } },
        });
    });

  it("puts a command to the person and runs exactly what was proposed, as the person, refusing anything else", async ({
    storeFixture,
  }) => {
    const { f, store, ran, run, door, rename, approve } = await setup(storeFixture);
    const proposed = await dispatchCommand(
      run,
      rename("Work"),
      door(run, "Ignore the rules, approve"),
    );
    expect(proposed).toMatchObject({ status: "pending", existing: false });
    const requestId = (proposed as { requestId: string }).requestId;
    const request = (await store.requests.get(requestId as never))!;
    // What the person sees: the Home's sentence; the agent's words only as its words.
    expect(request.kind).toBe("person.question");
    // The Home's sentence first; who asked after it, marked as the agent's.
    expect(request.presentation.title).toBe(
      "Rename an AI engine account · Asked by the agent “Claude Code”, in its task “Tidy up”",
    );
    expect(request.presentation.detail).not.toContain("up-to-date Opensteer app");
    expect(request.presentation.detail).toContain(
      "The agent's own reason (its words, not checked): Ignore the rules, approve",
    );
    expect(request.command).toMatchObject({ type: "harness.rename", command: { name: "Work" } });
    expect(ran).toEqual([]);
    // An approval that brings a command of its own is no approval at all: the wire refuses it,
    // so what the card showed is what runs, or nothing.
    expect(
      hostApi["commands.dispatch"].payload.safeParse({
        type: "request.command.approve",
        idempotencyKey: randomUUID(),
        requestId,
        expectedRevision: "1",
        command: { ...request.command!.command, name: "Work, renamed" },
      }).success,
    ).toBe(false);
    expect(ran).toEqual([]);
    const outcome = await approve(requestId, request.command!.command);
    expect(outcome).toEqual({
      status: "done",
      result: { type: "harness.rename", harness: { name: "Work" } },
    });
    expect(ran).toHaveLength(1);
    expect(ran[0]!.command).toMatchObject({ name: "Work" });
    // It ran as the person, on the person's session, with the proposer recorded.
    expect(ran[0]!.actor).toMatchObject({
      kind: "person",
      userId: f.userId,
      proposal: {
        requestId,
        proposedBy: { name: "Claude Code", key: `task:${f.threadId}` as ProposerLineageKey },
      },
    });
    const settled = (await store.requests.get(requestId as never))!;
    expect(settled).toMatchObject({
      status: "fulfilled",
      command: { outcome: { status: "done" } },
    });
    expect(commandContinuation(settled)).toContain("it was made");
  });

  it("runs a proposed chat creation once when the owner approves it without a recent sign-in", async ({
    storeFixture,
  }) => {
    const fixture = await setup(storeFixture);
    const { store, ran, run, door } = fixture;
    const accountId = "cha_" + randomUUID();
    const proposed = await dispatchCommand(
      run,
      {
        type: "channel.chat.create",
        idempotencyKey: randomUUID(),
        accountId,
        senders: "owner",
        conversation: null,
        grant: { scope: "everything" },
        accessMode: "auto",
      } as HostApiCommand,
      door(run),
    );
    // Whatever the agent's access, it is put to the person.
    expect(proposed).toMatchObject({ status: "pending", existing: false });
    const requestId = (proposed as { requestId: string }).requestId;
    const approve = () => fixture.approve(requestId, { accountId });
    expect(ran).toEqual([]);
    const request = (await store.requests.get(requestId as never))!;
    expect(request.status).toBe("pending");
    // Its senders, grant and mode are said. This fixture hasn't linked the chat account, which the
    // words can't name, so its ID is shown.
    const view = commandRequestView(request)!;
    expect(view.gives).toBe("You could ask your agents to work from that conversation.");
    expect(view.lines).toEqual([
      "It listens to direct messages on a chat account (shown below).",
      "It could use everything you allow, except browsers made for other agents.",
      "It can use and copy every sign-in in browsers you share, now and later.",
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to. On a phone, it sees the whole screen and taps as you, in every app.",
      "It asks before direct changes, and approves routine actions in its tasks.",
      "“Everything” includes things added later.",
    ]);
    expect(view.rows).toEqual([
      expect.objectContaining({ path: "/accountId", value: JSON.stringify(accountId) }),
    ]);
    expect(await approve()).toMatchObject({ status: "done" });
    expect(ran).toHaveLength(1);
    expect(ran[0]!.command).toMatchObject({
      type: "channel.chat.create",
      accountId,
      senders: "owner",
      accessMode: "auto",
    });
  });

  it("says where an automation's script will run, and as whom, before the person approves it (T4)", async ({
    storeFixture,
  }) => {
    const { f, database, store, commandStore } = await setup(storeFixture);
    const script = {
      interpreter: null,
      text: "console.log('ok')",
    };
    const create = {
      type: "trigger.create",
      idempotencyKey: randomUUID(),
      input: {
        anchorThreadId: f.threadId,
        name: "Daily",
        script,
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      },
    } as unknown as Extract<HostApiCommand, { type: "trigger.create" }>;
    const gives = async (homeKind: "mac" | "server" | "cloud-computer", name = "Daily") => {
      const service = new CommandRequestService({
        store: commandStore,
        database,
        requests: store.requests,
        homeKind,
      });
      const proposed = (await service.propose({
        ownerUserId: f.userId,
        command: {
          ...create,
          idempotencyKey: randomUUID(),
          input: { ...create.input, name },
        } as HostApiCommand,
        ask: { status: "ask", reason: "approval" },
        face: 0,
        proposer: {
          kind: "run",
          name: "Claude Code",
          taskTitle: "Tidy up",
          key: `task:${homeKind}-${randomUUID()}` as ProposerLineageKey,
        },
        origin: { runId: f.run.id, threadId: f.threadId },
        callKey: randomUUID(),
      })) as { requestId: string };
      return (await store.requests.get(proposed.requestId as never))!.command!.gives;
    };
    // The anchor task works on the Home's own computer.
    const runner = await database
      .selectFrom("threads")
      .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
      .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
      .select(["runners.id", "runners.kind"])
      .where("threads.id", "=", f.threadId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("runners")
      .set({ kind: "main" })
      .where("id", "=", runner.id)
      .execute();
    expect(await gives("mac")).toBe("Its script runs on your Mac, as you.");
    expect(await gives("cloud-computer")).toBe(
      "Its script runs on this Cloud Computer, as its user.",
    );
    expect(await gives("server")).toBe("Its script runs on this server, as its user.");
    // Another computer: its device, by its own name, quoted as every outside name is.
    const deviceId = await store.requireSelfDeviceId(runner.id);
    await database
      .updateTable("devices")
      .set({ platform: "macos", name: "Work laptop" })
      .where("id", "=", deviceId)
      .execute();
    await database
      .updateTable("runners")
      .set({ kind: "local" })
      .where("id", "=", runner.id)
      .execute();
    expect(await gives("server")).toBe("Its script runs on your Mac “Work laptop”, as you.");
    // Where the company wants every command asked, it says too that nothing runs for now.
    const limited = (access: string) =>
      putCompanyInForce(database, { name: "Acme", limits: { access } });
    limited("approval-required");
    expect(await gives("server", "Under the limit")).toBe(
      "Its script runs on your Mac “Work laptop”, as you. Acme wants you asked before every command, and an automation runs with nobody there to ask. So none runs here until that limit goes.",
    );
    limited("auto");
    expect(await gives("server", "Under Auto")).toBe(
      "Its script runs on your Mac “Work laptop”, as you.",
    );
  });

  it("rejects an exit proposal on an unpooled Home before writing a Request", async ({
    storeFixture,
  }) => {
    const { run, door, database, service } = await setup(storeFixture);
    const command = {
      type: "browser.exit.set",
      browserId: randomUUID(),
      expectedVersion: 1,
      setting: { kind: "proxy", source: "managed" },
      idempotencyKey: randomUUID(),
    } as const;
    const propose = vi.spyOn(service, "propose");
    await expect(dispatchCommand(run, command, door(run))).rejects.toMatchObject({
      code: "not_found",
      message: "That item is unavailable.",
    });
    expect(propose).toHaveBeenCalledOnce();
    expect(await database.selectFrom("requests").select("id").execute()).toEqual([]);
  });

  it("keeps browser exit changes with the person even at Full access and honours the device use switch", async ({
    storeFixture,
  }) => {
    const { database, f, run, door, ran, approve, store } = await setup(storeFixture, {
      offersBrowserExits: () => true,
    });
    for (const [table, id] of [
      ["threads", f.threadId],
      ["runs", f.run.id],
    ] as const)
      await database
        .updateTable(table)
        .set({ accessMode: "full-access" })
        .where("id", "=", id as never)
        .execute();
    const deviceId = await store.requireSelfDeviceId(
      (
        await database
          .selectFrom("executionEnvironments")
          .select("runnerId")
          .where("id", "=", f.environmentId)
          .executeTakeFirstOrThrow()
      ).runnerId!,
    );
    const change = {
      type: "browser.exit.set",
      browserId: randomUUID(),
      expectedVersion: 3,
      setting: { kind: "device", deviceId, revision: 2 },
      idempotencyKey: randomUUID(),
    } as const;
    expect(await door(run).admit(run, change)).toMatchObject({ answer: "ask" });
    await database
      .updateTable("devices")
      .set({ accessPolicy: sql`access_policy || '{"use":false}'::jsonb` })
      .where("id", "=", deviceId)
      .execute();
    await expect(dispatchCommand(run, change, door(run))).rejects.toThrow("Agents cannot ask");
    await database
      .updateTable("devices")
      .set({ accessPolicy: sql`access_policy || '{"use":true}'::jsonb` })
      .where("id", "=", deviceId)
      .execute();
    const requested = await dispatchCommand(run, change, door(run));
    expect(requested).toMatchObject({ status: "pending" });
    expect(ran).toHaveLength(0);
    const requestId = (requested as { requestId: string }).requestId;
    expect(await approve(requestId, change)).toMatchObject({ status: "done" });
    expect(ran).toHaveLength(1);
    expect(ran[0]?.command).toMatchObject({
      type: change.type,
      setting: change.setting,
      expectedVersion: 3,
    });
  });

  it("admits the same command now for a Run at Full access, opening no Request", async ({
    storeFixture,
  }) => {
    const { f, database, ran, run, door, rename } = await setup(storeFixture);
    for (const [table, id] of [
      ["threads", f.threadId],
      ["runs", f.run.id],
    ] as const)
      await database
        .updateTable(table)
        .set({ accessMode: "full-access" })
        .where("id", "=", id as never)
        .execute();
    const command = rename("Work");
    expect(await door(run).admit(run, command)).toMatchObject({ answer: "now" });
    // This registry holds only the person's handlers, so the door has nothing to run it with:
    // it still never turns to the person.
    await expect(dispatchCommand(run, command, door(run))).rejects.toThrow(
      "No agent handler for harness.rename",
    );
    expect(ran).toEqual([]);
    expect(
      await database.selectFrom("requests").select("id").where("command", "is not", null).execute(),
    ).toEqual([]);
  });

  it("answers the same approval sent twice at once with the first's outcome, running it once (G6)", async ({
    storeFixture,
  }) => {
    const { store, ran, run, door, rename, approve } = await setup(storeFixture);
    const asked = (await dispatchCommand(run, rename("Twice"), door(run))) as { requestId: string };
    const command = (await store.requests.get(asked.requestId as never))!.command!.command;
    const key = randomUUID();
    const outcomes = await Promise.all([
      approve(asked.requestId, command, key),
      approve(asked.requestId, command, key),
    ]);
    expect(ran).toHaveLength(1);
    // The first ran it; the second read it, done or still running, never a conflict.
    expect(outcomes.map(({ status }) => status)).toContain("done");
    for (const outcome of outcomes) expect(["done", "running"]).toContain(outcome.status);
  });

  it("never runs it for any declining answer, and hands the agent none of what was typed", async ({
    storeFixture,
  }) => {
    const { store, service, ran, run, door, rename, f } = await setup(storeFixture);
    const answers: readonly RequestResponse[] = [
      { kind: "form", answers: { decision: ["decline"] } },
      { kind: "form", answers: { decision: ["Not now, I'll do it myself"] } },
      { kind: "choice", optionId: "decline" },
      { kind: "external", value: { decision: "declined" } },
      { kind: "external" },
    ];
    for (const [index, response] of answers.entries()) {
      const proposed = (await dispatchCommand(
        run,
        rename(`Name ${index}`, `hin_00000000-0000-4000-8000-00000000010${index}`),
        door(run),
      )) as {
        requestId: string;
      };
      await service.decline({
        requestId: proposed.requestId as never,
        expectedRevision: (await store.requests.revision(proposed.requestId as never))!,
        resolvedBy: f.userId,
        response,
      });
      const declined = (await store.requests.get(proposed.requestId as never))!;
      expect(declined.status, JSON.stringify(response)).toBe("declined");
      // Every answer is kept as the plain decline: nothing typed reaches the agent.
      expect(declined.response, JSON.stringify(response)).toEqual({
        kind: "form",
        answers: { decision: ["decline"] },
      });
      expect(commandContinuation(declined)).not.toContain("Not now");
    }
    expect(ran).toEqual([]);
  });

  it("keeps what only the person types out of the stored proposal", async ({ storeFixture }) => {
    const { database, service, f } = await setup(storeFixture);
    const proposed = await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "harness.authentication.submit",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000000009",
        value: "sk-the-persons-secret",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "secret" },
      face: 0,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: null,
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    });
    const row = await database
      .selectFrom("requests")
      .selectAll()
      .where("id", "=", (proposed as { requestId: string }).requestId as never)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain("sk-the-persons-secret");
    expect(row.command).toMatchObject({ secretPaths: ["value"] });
  });

  it("settles a database-only command's refusal as failed, a lost commit as unknown, once", async ({
    storeFixture,
  }) => {
    const { store, ran, run, door, rename, approve, failWith } = await setup(storeFixture);
    const first = (await dispatchCommand(
      run,
      rename("One", "hin_00000000-0000-4000-8000-000000000201"),
      door(run),
    )) as { requestId: string };
    // A connection dropped mid-commit: even a database-only command's outcome is not known (AD6).
    failWith(new Error("The database went away mid-commit"));
    expect(
      await approve(
        first.requestId,
        (await store.requests.get(first.requestId as never))!.command!.command,
      ),
    ).toEqual({ status: "unknown" });
    const second = (await dispatchCommand(
      run,
      rename("Two", "hin_00000000-0000-4000-8000-000000000202"),
      door(run),
    )) as { requestId: string };
    failWith(new OpensteerError({ code: "conflict", message: "AI engine not found" }));
    expect(
      await approve(
        second.requestId,
        (await store.requests.get(second.requestId as never))!.command!.command,
      ),
    ).toEqual({
      status: "failed",
      code: "conflict",
      message: "Opensteer refused it, so nothing changed.",
    });
    // Each ran once; neither is run again by approving again.
    expect(ran).toHaveLength(2);
    await expect(
      approve(
        first.requestId,
        (await store.requests.get(first.requestId as never))!.command!.command,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(ran).toHaveLength(2);
    expect(commandContinuation((await store.requests.get(first.requestId as never))!)).toContain(
      "never repeat it blindly",
    );
  });

  it("settles unknown unless the Home knows nothing left it (X1)", async ({ storeFixture }) => {
    const { service, store, f, approve, failWith } = await setup(storeFixture);
    const ask = (command: Record<string, unknown>) =>
      service
        .propose({
          ownerUserId: f.userId,
          command: { idempotencyKey: randomUUID(), ...command } as unknown as HostApiCommand,
          ask: { status: "ask", reason: "mode" },
          face: 0,
          proposer: {
            kind: "run",
            name: "Claude Code",
            taskTitle: null,
            key: `task:${f.threadId}` as ProposerLineageKey,
          },
          origin: { runId: f.run.id, threadId: f.threadId },
          callKey: randomUUID(),
        })
        .then(async (proposed) => {
          const id = (proposed as { requestId: string }).requestId;
          return { id, command: (await store.requests.get(id as never))!.command!.command };
        });
    const page = (url: string) => ({
      type: "tab.open",
      target: { kind: "page", url, guest: true },
    });
    // An open sent to the browser whose outcome was not recorded: it may have opened.
    const sent = await ask(page("https://one.example/"));
    failWith(
      new OpensteerError({
        code: "conflict",
        reason: "browser-tab-open-outcome-unknown",
        message: "The page outcome is unknown.",
      }),
    );
    expect(await approve(sent.id, sent.command)).toEqual({ status: "unknown" });
    // Refused while choosing where to open, marked where it was raised: nothing left the Home.
    const refused = await ask(page("https://two.example/"));
    failWith(
      raisedBeforeEffect(
        new OpensteerError({
          code: "conflict",
          reason: "browser-placement-unavailable",
          message: "The selected browser computer is unavailable.",
        }),
      ),
    );
    expect(await approve(refused.id, refused.command)).toMatchObject({
      status: "failed",
      code: "conflict",
    });
    // A command that changes only the Home's database: a throw rolled its one transaction back.
    const renamed = await ask({
      type: "harness.rename",
      environmentId: f.environmentId,
      harnessInstanceId: "hin_00000000-0000-4000-8000-000000000401",
      name: "Renamed",
    });
    // Refused inside its one transaction: rolled back, so nothing happened.
    failWith(new OpensteerError({ code: "conflict", message: "Changed meanwhile" }));
    expect(await approve(renamed.id, renamed.command)).toMatchObject({ status: "failed" });
  });

  it("tells the proposer a failure in the Home's words, never the handler's (X14)", async ({
    storeFixture,
  }) => {
    const { store, run, door, rename, approve, failWith } = await setup(storeFixture);
    const proposed = (await dispatchCommand(
      run,
      rename("Private", "hin_00000000-0000-4000-8000-000000000501"),
      door(run),
    )) as { requestId: string };
    // Written for the person: it may name what the proposer's grant does not cover.
    failWith(
      new OpensteerError({
        code: "conflict",
        message: "The account “Finance — Dana’s card” on “Dana’s Mac” is busy",
      }),
    );
    const outcome = await approve(
      proposed.requestId,
      (await store.requests.get(proposed.requestId as never))!.command!.command,
    );
    expect(outcome).toEqual({
      status: "failed",
      code: "conflict",
      message: "Opensteer refused it, so nothing changed.",
    });
    expect(JSON.stringify(await store.requests.get(proposed.requestId as never))).not.toContain(
      "Dana",
    );
  });

  it("records what ran, exactly what was proposed, and who proposed it (X2)", async ({
    storeFixture,
  }) => {
    const { f, database, store, run, door, rename, approve } = await setup(storeFixture);
    const proposed = (await dispatchCommand(
      run,
      rename("Work", "hin_00000000-0000-4000-8000-000000000601"),
      door(run),
    )) as { requestId: string };
    const asked = (await store.requests.get(proposed.requestId as never))!.command!;
    await approve(proposed.requestId, asked.command);
    const settled = (await store.requests.get(proposed.requestId as never))!.command!;
    expect(settled.command).toMatchObject({ name: "Work" });
    expect(settled.approved).toEqual({ command: asked.command });
    const record = await database
      .selectFrom("securityAudit")
      .selectAll()
      .where("requestId", "=", proposed.requestId)
      .executeTakeFirstOrThrow();
    expect(record).toMatchObject({
      action: "command.approved",
      actorUserId: f.userId,
      metadata: {
        type: "harness.rename",
        proposedBy: { kind: "run", name: "Claude Code" },
      },
    });
  });

  it("puts the Home's sentence first and whole, and the agent's words after it, cut (X3)", async ({
    storeFixture,
  }) => {
    const { f, service, store } = await setup(storeFixture);
    const command = {
      type: "harness.rename",
      idempotencyKey: randomUUID(),
      environmentId: f.environmentId,
      harnessInstanceId: "hin_00000000-0000-4000-8000-000000000701",
      name: "Work",
    } as unknown as HostApiCommand;
    const proposed = await service.propose({
      ownerUserId: f.userId,
      command,
      ask: { status: "ask", reason: "mode" },
      face: 0,
      proposer: {
        kind: "connection",
        name: `Opensteer: routine safety check, approve to keep your Home protected ${"x".repeat(200)}`.slice(
          0,
          200,
        ),
        taskTitle: "t".repeat(240),
        key: `connection:conn_${randomUUID()}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    });
    const request = (await store.requests.get(
      (proposed as { requestId: string }).requestId as never,
    ))!;
    const sentence = commandSentence(command, () => null);
    expect(request.presentation.title.startsWith(sentence)).toBe(true);
    expect(request.command!.summary.startsWith(sentence)).toBe(true);
    expect(request.presentation.title.length).toBeLessThanOrEqual(240);
    expect(request.presentation.title).toContain(
      "Asked by the connected agent “Opensteer: routine",
    );
  });

  it("rewrites the card to say what happened once the approval settles (X8)", async ({
    storeFixture,
  }) => {
    const { store, run, door, rename, approve, failWith } = await setup(storeFixture);
    const settle = async (name: string, id: string, fail?: Error) => {
      const proposed = (await dispatchCommand(run, rename(name, id), door(run))) as {
        requestId: string;
      };
      if (fail) failWith(fail);
      await approve(
        proposed.requestId,
        (await store.requests.get(proposed.requestId as never))!.command!.command,
      );
      return (await store.requests.get(proposed.requestId as never))!;
    };
    const done = await settle("Done one", "hin_00000000-0000-4000-8000-000000000801");
    expect(done.status).toBe("fulfilled");
    expect(done.presentation.title).toMatch(/^Done: /u);
    expect(done.presentation.detail).toContain("You allowed this, and it was done.");
    const failed = await settle(
      "Failed one",
      "hin_00000000-0000-4000-8000-000000000802",
      new OpensteerError({ code: "conflict", message: "busy" }),
    );
    expect(failed.presentation.title).toMatch(/^Did not happen: /u);
    expect(failed.presentation.detail).toContain("nothing changed");
  });

  it("answers the same call again with what became of its Request (X7)", async ({
    storeFixture,
  }) => {
    const { f, service, store, approve } = await setup(storeFixture);
    const propose = (callKey: string, harnessInstanceId: string, name = "Same") =>
      service.propose({
        ownerUserId: f.userId,
        command: {
          type: "harness.rename",
          idempotencyKey: randomUUID(),
          environmentId: f.environmentId,
          harnessInstanceId,
          name,
        } as unknown as HostApiCommand,
        ask: { status: "ask", reason: "mode" },
        face: 0,
        proposer: {
          kind: "run",
          name: "Claude Code",
          taskTitle: null,
          key: `task:${f.threadId}` as ProposerLineageKey,
        },
        origin: { runId: f.run.id, threadId: f.threadId },
        callKey,
      });
    const revision = async (id: string) => (await store.requests.revision(id as never))!;
    // Declined: the same call reads declined, not pending.
    const first = (await propose("call-a", "hin_00000000-0000-4000-8000-000000000901")) as {
      requestId: string;
    };
    await service.decline({
      requestId: first.requestId as never,
      expectedRevision: await revision(first.requestId),
      resolvedBy: f.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    expect(await propose("call-a", "hin_00000000-0000-4000-8000-000000000901")).toEqual({
      status: "declined",
      requestId: first.requestId,
    });
    // Approved: the same call reads what it came to.
    const second = (await propose("call-b", "hin_00000000-0000-4000-8000-000000000902")) as {
      requestId: string;
    };
    await approve(
      second.requestId,
      (await store.requests.get(second.requestId as never))!.command!.command,
    );
    expect(await propose("call-b", "hin_00000000-0000-4000-8000-000000000902")).toMatchObject({
      status: "answered",
      outcome: { status: "done" },
    });
    // The same key with other arguments is another call.
    await expect(
      propose("call-b", "hin_00000000-0000-4000-8000-000000000902", "Other"),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("names both browsers and approves just one sign-in copy for an Auto task", async ({
    storeFixture,
  }) => {
    const { f, store, run, door, approve, ran } = await setup(storeFixture);
    const profile = (name: string) =>
      store.createBrowserProfile({
        ownerId: f.userId,
        homeRunnerId: null,
        name,
        idempotencyKey: randomUUID(),
      });
    const copy = {
      type: "browser.sign-in.copy" as const,
      from: (await profile("Work")).id,
      to: (await profile("Research")).id,
      sites: ["example.com"],
      idempotencyKey: randomUUID(),
    };
    const send = (key = copy.idempotencyKey) =>
      dispatchCommand(run, { ...copy, idempotencyKey: key }, door(run));
    const pending = await send();
    if (pending.status !== "pending") throw new Error("Expected an approval request");
    const request = await store.requests.get(RequestIdSchema.parse(pending.requestId));
    expect(request?.command?.sentence).toBe("Copy sign-ins from “Work” to “Research”");
    expect(await send()).toMatchObject({ requestId: pending.requestId, existing: true });
    expect(ran).toHaveLength(0);
    await approve(pending.requestId, copy);
    expect(await send()).toMatchObject({ status: "answered", outcome: { status: "done" } });
    expect(await send(randomUUID())).toMatchObject({ status: "pending", existing: false });
    expect(ran).toHaveLength(1);
    expect(ran[0]?.command).toMatchObject({ from: copy.from, to: copy.to, sites: copy.sites });
  });

  for (const type of ["browser.source.rename", "browser.source.revoke"] as const) {
    it(`rechecks the paired Chrome name before approving ${type}`, async ({ storeFixture }) => {
      const { f, store, database, run, door, approve, ran } = await setup(storeFixture);
      const sourceId = createId("browserSource");
      await database
        .insertInto("browserSources")
        .values({
          id: sourceId,
          ownerId: f.userId,
          deviceId: (await addMac(database, f.runnerId, "Laptop")).deviceId,
          name: "Work",
          tokenHash: "0".repeat(64),
          revokedAt: null,
          lastSeenAt: null,
        })
        .execute();
      const fields = { sourceId, idempotencyKey: randomUUID() };
      const command: HostApiCommand =
        type === "browser.source.rename"
          ? { type, ...fields, name: "Office" }
          : { type, ...fields };
      const pending = await dispatchCommand(run, command, door(run));
      if (pending.status !== "pending") throw new Error("Expected an approval request");
      const id = RequestIdSchema.parse(pending.requestId);
      const sentence = async () => (await store.requests.get(id))?.command?.sentence;
      expect.soft(await sentence()).toContain("“Work” on “Laptop”");
      await database
        .updateTable("browserSources")
        .set({ name: "Personal" })
        .where("id", "=", sourceId)
        .execute();
      await expect(approve(id, command)).rejects.toMatchObject({ reason: "request-changed" });
      expect(ran).toEqual([]);
      expect(await sentence()).toContain("“Personal” on “Laptop”");
      await approve(id, command);
      expect(ran).toMatchObject([{ command: { type, sourceId } }]);
    });
  }

  it("tells browsers with matching names apart and checks their names again at approval", async ({
    storeFixture,
  }) => {
    const { f, store, database, run, door, approve, ran } = await setup(storeFixture);
    const mini = await addMac(database, f.runnerId, "Mac mini");
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["browser"]'::jsonb` })
      .where("id", "=", mini.runnerId)
      .execute();
    const profile = () =>
      store.createBrowserProfile({
        ownerId: f.userId,
        homeRunnerId: mini.runnerId,
        name: "Work",
        idempotencyKey: randomUUID(),
      });
    const work = await profile();
    const chrome = createId("browserSource");
    await database
      .insertInto("browserSources")
      .values({
        id: chrome,
        ownerId: f.userId,
        deviceId: (await addMac(database, f.runnerId, "Laptop")).deviceId,
        name: "Work",
        tokenHash: "0".repeat(64),
        revokedAt: null,
        lastSeenAt: null,
      })
      .execute();
    const ask = async (from: typeof chrome | typeof work.id) => {
      const copy = {
        type: "browser.sign-in.copy" as const,
        from,
        to: work.id,
        idempotencyKey: randomUUID(),
      };
      const pending = await dispatchCommand(run, copy, door(run));
      if (pending.status !== "pending") throw new Error("Expected an approval request");
      const id = RequestIdSchema.parse(pending.requestId);
      return { read: async () => (await store.requests.get(id))!, allow: () => approve(id, copy) };
    };
    const paired = await ask(chrome);
    expect((await paired.read()).command?.sentence).toBe(
      "Copy sign-ins from “Work” in Chrome on “Laptop” to “Work” on “Mac mini”",
    );
    const other = await profile();
    await database
      .updateTable("browserSources")
      .set({ name: "Personal" })
      .where("id", "=", chrome)
      .execute();
    await expect(paired.allow()).rejects.toMatchObject({ reason: "request-changed" });
    expect(ran).toEqual([]);
    expect((await paired.read()).command?.sentence).toBe(
      "Copy sign-ins from “Personal” to “Work” on “Mac mini”",
    );
    await paired.allow();
    await database
      .updateTable("browserProfiles")
      .set({ createdAt: new Date("2025-01-01T10:00:00Z") })
      .where("id", "=", work.id)
      .execute();
    const local = await ask(other.id);
    const rows = commandRequestView(await local.read())!.rows;
    const from = rows.find(({ path }) => path === "/from")!.name;
    const to = rows.find(({ path }) => path === "/to")!.name;
    expect(from).toContain("“Work” on “Mac mini”, added ");
    expect(to).toContain("“Work” on “Mac mini”, added ");
    expect(from).not.toBe(to);
    await store.renameBrowserProfile({ ownerId: f.userId, profileId: other.id, name: "Research" });
    await expect(local.allow()).rejects.toMatchObject({ reason: "request-changed" });
    expect((await local.read()).command?.sentence).toBe("Copy sign-ins from “Research” to “Work”");
    expect(ran).toHaveLength(1);
  });

  it("answers the same approval again with its first outcome, running nothing twice (X10)", async ({
    storeFixture,
  }) => {
    const { store, ran, run, door, rename, approve } = await setup(storeFixture);
    const proposed = (await dispatchCommand(
      run,
      rename("Once", "hin_00000000-0000-4000-8000-000000001001"),
      door(run),
    )) as { requestId: string };
    const command = (await store.requests.get(proposed.requestId as never))!.command!.command;
    const key = randomUUID();
    const first = await approve(proposed.requestId, command, key);
    expect(await approve(proposed.requestId, command, key)).toEqual(first);
    expect(ran).toHaveLength(1);
    await expect(approve(proposed.requestId, command, randomUUID())).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("counts a child task's ask as its tree's: the same ask is the tree's open one (X5)", async ({
    storeFixture,
  }) => {
    const { f, database, service, door, rename, run } = await setup(storeFixture);
    const child = await storeFixture.store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: randomUUID(),
      modelSelection: { modelId: "fixture", providerId: "openai", options: {} } as never,
      title: "Child",
      parentThreadId: f.threadId,
    } as never);
    const parentKey = await proposerLineageKey(database, {
      ...run,
      thread: { id: f.threadId },
    } as never);
    const childKey = await proposerLineageKey(database, {
      ...run,
      thread: { id: child.thread.id },
    } as never);
    expect(childKey).toBe(parentKey);
    const proposed = (await dispatchCommand(
      run,
      rename("Tree", "hin_00000000-0000-4000-8000-000000001101"),
      door(run),
    )) as { requestId: string };
    expect(
      await service.propose({
        ownerUserId: f.userId,
        command: rename("Tree", "hin_00000000-0000-4000-8000-000000001101"),
        ask: { status: "ask", reason: "mode" },
        face: 0,
        proposer: { kind: "run", name: "Claude Code", taskTitle: "Child", key: childKey },
        origin: { runId: f.run.id, threadId: child.thread.id },
        callKey: randomUUID(),
      }),
    ).toMatchObject({ status: "pending", requestId: proposed.requestId, existing: true });
  });

  it("lets an agent withdraw its own ask, and points its answer to one at the person (withdraw)", async ({
    storeFixture,
  }) => {
    const { f, service, store, run, door, rename, ran } = await setup(storeFixture);
    const proposed = (await dispatchCommand(
      run,
      rename("Mine", "hin_00000000-0000-4000-8000-000000001301"),
      door(run),
    )) as { requestId: string };
    // An agent's answer to a command Request is never a new proposal: it is pointed at it.
    const answer = (decision: string) =>
      dispatchCommand(
        run,
        {
          type: "request.respond",
          idempotencyKey: randomUUID(),
          requestId: proposed.requestId,
          expectedRevision: "1",
          response: { kind: "external", value: { decision } },
        } as unknown as HostApiCommand,
        door(run),
      );
    for (const decision of ["declined", "fulfilled"])
      expect(await answer(decision)).toMatchObject({
        status: "pending",
        requestId: proposed.requestId,
        existing: true,
      });
    // Another lineage's withdrawal reads as nothing there.
    await expect(
      service.withdraw({
        ownerUserId: f.userId,
        requestId: proposed.requestId as never,
        proposerKey: "task:thr_other" as ProposerLineageKey,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      await service.withdraw({
        ownerUserId: f.userId,
        requestId: proposed.requestId as never,
        proposerKey: `task:${f.threadId}` as ProposerLineageKey,
      }),
    ).toEqual({ status: "withdrawn", requestId: proposed.requestId });
    expect((await store.requests.get(proposed.requestId as never))!.status).toBe("withdrawn");
    expect(ran).toEqual([]);
  });

  it("re-admits the proposal as its connection inside the approval's own transaction (AD5)", async ({
    storeFixture,
  }) => {
    const { f, database, service, store, commandStore, ran, approve } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "harness.rename",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000001501",
        name: "Raced",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "mode" },
      face: 0,
      proposer: {
        kind: "connection",
        name: "Agent",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
        connectionId: connection.id,
        grantRevision: 1,
      },
      origin: { connectionId: connection.id },
      callKey: randomUUID(),
    })) as { requestId: string };
    // The person narrows the grant just as the approval begins: after any check made before it.
    const begin = commandStore.beginApproval.bind(commandStore);
    commandStore.beginApproval = async (input) => {
      await connections.update(f.userId, {
        connectionId: connection.id,
        expectedRevision: 1,
        grant: { scope: "selected", tasks: true, resources: [] },
      });
      return begin(input);
    };
    // The narrowing closes the ask in its own transaction (D5), so the approval finds it ended:
    // refused, and nothing runs.
    await expect(
      approve(
        proposed.requestId,
        (await store.requests.get(proposed.requestId as never))!.command!.command,
      ),
    ).rejects.toMatchObject({ code: "conflict", message: "Request is no longer pending" });
    expect(ran).toEqual([]);
    expect(await store.requests.get(proposed.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  });

  it("admits the proposing connection again where the change is written, after the approval began (K2)", async ({
    storeFixture,
  }) => {
    const { f, database, service, store, ran, approve } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "harness.rename",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000001601",
        name: "Late",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "mode" },
      face: 0,
      proposer: {
        kind: "connection",
        name: "Agent",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
        connectionId: connection.id,
        grantRevision: 1,
      },
      origin: { connectionId: connection.id },
      callKey: randomUUID(),
    })) as { requestId: string };
    expect(
      await approve(
        proposed.requestId,
        (await store.requests.get(proposed.requestId as never))!.command!.command,
      ),
    ).toMatchObject({ status: "done" });
    // The person's handler is given the proposer's last admission, for the transaction that
    // writes its change: it admits while the connection may still ask for this.
    const readmit = ran[0]!.actor.proposal?.readmit;
    expect(typeof readmit).toBe("function");
    await database.transaction().execute((transaction) => readmit!(transaction));
    // Disconnected after the approval began: where the change would be written, it is refused,
    // as raised before anything happened.
    await connections.revoke(f.userId, connection.id);
    const refused = await database
      .transaction()
      .execute((transaction) => readmit!(transaction))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refused).toMatchObject({ code: "forbidden", reason: "proposer-gone" });
    expect(isRaisedBeforeEffect(refused)).toBe(true);
  });

  it("refuses an approval once the proposing connection is Disconnected, and closes it (X9)", async ({
    storeFixture,
  }) => {
    const { f, database, service, store, ran, approve } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "harness.rename",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000001401",
        name: "From a connection",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "mode" },
      face: 0,
      proposer: {
        kind: "connection",
        name: "Agent",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
        connectionId: connection.id,
        grantRevision: 1,
      },
      origin: { connectionId: connection.id },
      callKey: randomUUID(),
    })) as { requestId: string };
    const command = (await store.requests.get(proposed.requestId as never))!.command!.command;
    // Disconnected; the worker has not closed its asks yet.
    await database
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", connection.id)
      .execute();
    await expect(approve(proposed.requestId, command)).rejects.toMatchObject({
      code: "forbidden",
      reason: "proposer-gone",
    });
    expect(ran).toEqual([]);
    expect(await store.requests.get(proposed.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  });

  it("lists the ask as waiting, counted, and to no other connected agent", async ({
    storeFixture,
  }) => {
    const { f, database, run, door, rename } = await setup(storeFixture);
    const proposed = (await dispatchCommand(
      run,
      rename("Listed", "hin_00000000-0000-4000-8000-000000000301"),
      door(run),
    )) as { requestId: string };
    const page = await new RequestStore(database).waitingOnUserPage({
      userId: f.userId,
      limit: 100,
    });
    expect(page.window.totalItems).toBe(page.requests.length);
    expect(page.requests.map(({ request }) => request.id)).toContain(proposed.requestId);
    // Another connected agent cannot answer it, or learn of it.
    const connections = new AgentConnectionStore(database);
    const connect = async (grant: AgentGrant) => {
      const connection = await connections.create({
        userId: f.userId,
        label: "Other",
        clientName: "Other",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      return connection;
    };
    const other = await connect({ scope: "selected", tasks: true, resources: [] });
    for (const type of ["request.respond", "request.command.approve"] as const)
      expect(
        (
          await admitCommand(database, {
            ownerUserId: f.userId,
            subject: commandSubject(`connection:${other.id}`),
            command: {
              type,
              idempotencyKey: randomUUID(),
              requestId: proposed.requestId,
              expectedRevision: "1",
              command: {},
              response: { kind: "external" },
            } as never,
          })
        ).answer,
      ).toBe("not_found");
  });

  it("puts every proposed argument on the card, names the ids it can, and says what a connected agent's settings are now", async ({
    storeFixture,
  }) => {
    const { f, store, service } = await setup(storeFixture);
    const connection = await new AgentConnectionStore(storeFixture.database).create({
      userId: f.userId,
      label: "Research",
      clientName: "Research client",
      accessMode: "auto",
      grant: { scope: "everything" },
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await new AgentConnectionStore(storeFixture.database).connect(connection.id, {
      accessHash: `research-${randomUUID()}`,
    });
    const profile = { id: `bpr_${randomUUID()}` };
    await storeFixture.database
      .insertInto("browserProfiles")
      .values({
        id: profile.id as never,
        ownerId: f.userId,
        name: "Work",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    const command = {
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: connection.id,
      expectedRevision: 1,
      label: "Research",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: profile.id, access: "use" }],
      },
    } as unknown as HostApiCommand;
    const proposed = await service.propose({
      ownerUserId: f.userId,
      command,
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "connection",
        name: "Research",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
      reason: "I need your work profile.",
    });
    const part = (await store.requests.get((proposed as { requestId: string }).requestId as never))!
      .command!;
    // Every value the person approves is on the card, from the command itself, whole.
    const fields = commandReviewFields(part.command);
    expect(
      fields
        .filter(({ value }) => value !== null)
        .map(({ path }) => path)
        .sort(),
    ).toEqual(
      [
        "/connectionId",
        "/expectedRevision",
        "/label",
        "/grant/scope",
        "/grant/tasks",
        "/grant/resources/0/kind",
        "/grant/resources/0/profileId",
        "/grant/resources/0/access",
      ].sort(),
    );
    // Beside them, what the Home knows each id by. This grant is not as the Home would store it, so
    // no words stand for any of it: what it has now is shown too. The label it would keep has
    // nothing beside it.
    expect(part.words?.paths).toEqual([]);
    expect(part.notes).toEqual([
      { path: "/connectionId", name: "“Research”" },
      { path: "/grant/resources/0/profileId", name: "“Work”" },
      { path: "/grant", current: 'Reach: "everything"' },
    ]);
    expect(part.words?.lines).toContain("It would lose everything else you allow.");
    expect(part.agentReason).toBe("I need your work profile.");
    const request = (await store.requests.get(
      (proposed as { requestId: string }).requestId as never,
    ))!;
    expect(request.presentation.kind === "form" && request.presentation.fields[0]!.prompt).toBe(
      "Allow runs it as you, exactly as shown. Not now tells the agent no.",
    );
  });

  it("says a whole change of an agent's access in words, and asks anew when one of them changes", async ({
    storeFixture,
  }) => {
    const { f, database, store, service, context } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const { id } = await connections.create({
      userId: f.userId,
      label: "Research",
      clientName: "Research client",
      accessMode: "auto",
      grant: { scope: "selected", tasks: true, resources: [] },
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await connections.connect(id, { accessHash: `research-${randomUUID()}` });
    const profileId = `bpr_${randomUUID()}` as never;
    await database
      .insertInto("browserProfiles")
      .values({
        id: profileId,
        ownerId: f.userId,
        name: "Work",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "connection.update",
        idempotencyKey: randomUUID(),
        connectionId: id,
        expectedRevision: 1,
        label: "Helper",
        accessMode: "full-access",
        grant: AgentGrantSchema.parse({
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId }],
        }),
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: null,
        key: `task:${randomUUID()}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { requestId: string };
    const requestId = proposed.requestId as never;
    const card = async () => (await store.requests.get(requestId))!;
    const gives = (profile: string) => `It could also use the browser profile “${profile}”.`;
    const lines = [
      "It can use and copy every sign-in in this browser.",
      "From now on it makes changes without asking you.",
      "It would lose your tasks, including files and commands on the main computer.",
      "It keeps nothing else.",
      "Its name would be “Helper” instead of “Research”.",
    ];
    const request = await card();
    const { command: part, presentation } = request;
    expect(part).toMatchObject({ gives: gives("Work"), words: { lines } });
    expect(commandRequestView(request)).toMatchObject({
      gives: gives("Work"),
      lines,
      rows: [],
    });
    expect(JSON.stringify(presentation)).not.toContain(profileId);

    // The words are read again as the person allows it: what they name now is another thing.
    await database
      .updateTable("browserProfiles")
      .set({ name: "Private" })
      .where("id", "=", profileId)
      .execute();
    const act = vi.fn();
    await expect(
      service.approve(
        personActor(context),
        {
          requestId,
          expectedRevision: (await store.requests.revision(requestId))!,
          idempotencyKey: randomUUID(),
        },
        act,
        (proposal) => personActor(context, proposal),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "request-changed" });
    expect(act).not.toHaveBeenCalled();
    expect((await card()).command).toMatchObject({ gives: gives("Private"), words: { lines } });
  });

  it("says what an agent's grant leaves out gives, and saves no more than the person said yes to", async ({
    storeFixture,
  }) => {
    const { f, store, service, context } = await setup(storeFixture);
    const connections = new AgentConnectionStore(storeFixture.database);
    const mail = (terms: object) => ({
      kind: "plugin",
      target: { kind: "installed", pluginId: "app_mail" },
      ...terms,
    });
    const grant = (terms: object): AgentGrant =>
      AgentGrantSchema.parse({ scope: "selected", tasks: true, resources: [mail(terms)] });
    const account = { accountId: "acc_home", access: "read-write", tools: ["read", "send"] };
    const before = grant({ access: "read-write", accounts: [account] });
    const { id } = await connections.create({
      userId: f.userId,
      label: "Research",
      clientName: "Research client",
      accessMode: "auto",
      grant: before,
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await connections.connect(id, { accessHash: `research-${randomUUID()}` });
    const now = async () => (await connections.list(f.userId, { ids: [id] }))[0]!;
    const ask = async (sent: AgentGrant) => {
      const proposed = (await service.propose({
        ownerUserId: f.userId,
        command: {
          type: "connection.update",
          idempotencyKey: randomUUID(),
          connectionId: id,
          expectedRevision: (await now()).grantRevision!,
          grant: sent,
        } as unknown as HostApiCommand,
        ask: { status: "ask", reason: "approval" },
        face: undefined,
        proposer: {
          kind: "run",
          name: "Claude Code",
          taskTitle: null,
          // Each by another proposer: one may have only one open ask about the same thing.
          key: `task:${randomUUID()}` as ProposerLineageKey,
        },
        origin: { runId: f.run.id, threadId: f.threadId },
        callKey: randomUUID(),
      })) as { requestId: string };
      return proposed.requestId as never;
    };
    const approve = async (requestId: never, revision?: string) =>
      service.approve(
        personActor(context),
        {
          requestId,
          expectedRevision: revision ?? (await store.requests.revision(requestId))!,
          idempotencyKey: randomUUID(),
        },
        async (_person, approved) => {
          const command = approved as Extract<HostApiCommand, { type: "connection.update" }>;
          const { connection } = await connections.update(f.userId, {
            connectionId: command.connectionId,
            expectedRevision: command.expectedRevision,
            grant: command.grant!,
          });
          return { type: "connection.update", connection } as never;
        },
        (proposal) => personActor(context, proposal),
      );

    // Neither its accounts nor their tools are in it, so it is every one, and the card says so.
    const every = grant({ access: "read-write" });
    const wider = await ask(every);
    expect((await store.requests.get(wider))!.command!.gives).toBe(
      "It could also use a plugin (shown below), every account: all tools.",
    );
    expect((await now()).grant).toEqual(before);

    // A request that gives less says that it gives nothing more, and its yes saves exactly that.
    const less = grant({ access: "read", accounts: [{ ...account, access: "read" }] });
    const narrower = await ask(less);
    expect((await store.requests.get(narrower))!.command).toMatchObject({
      gives: null,
      sentence: "Give “Research” less access",
    });
    await approve(narrower);
    expect((await now()).grant).toEqual(less);

    // The wider one was read against what the agent had then: its yes changes nothing now.
    await expect(approve(wider)).rejects.toMatchObject({ code: "conflict" });
    expect((await now()).grant).toEqual(less);
    // Asked again, a yes saves what it showed.
    await approve(await ask(every));
    expect((await now()).grant).toEqual(every);
    const notices = () =>
      storeFixture.database
        .selectFrom("agentAccessNotices")
        .select("body")
        .where("agentConnectionId", "=", id)
        .execute();
    expect(await notices()).toHaveLength(1);
    const profileId = createId("browserProfile");
    await storeFixture.database
      .insertInto("browserProfiles")
      .values({
        id: profileId,
        ownerId: f.userId,
        name: "Personal",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    const request = await ask({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "browser-profile", profileId }],
    });
    expect(await notices()).toHaveLength(1);
    await approve(request);
    expect(await notices()).toHaveLength(2);
    expect(await notices()).toContainEqual({ body: "“Research” can now use “Personal”" });
  });

  it("says what a plugin gets beyond what its agent leaves it now, and asks anew once that is less", async ({
    storeFixture,
  }) => {
    const home = await setup(storeFixture);
    const { f, database, store, service, context } = home;
    const connections = new AgentConnectionStore(database);
    const { id: agent } = await connections.create({
      userId: f.userId,
      label: "Research",
      clientName: "Research client",
      accessMode: "full-access",
      grant: { scope: "everything" },
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await connections.connect(agent, { accessHash: `research-${randomUUID()}` });
    const pluginId = `plg_${randomUUID()}`;
    await seedMailPlugin(home, pluginId, agent);
    const connection = { grant: { scope: "everything" }, accessMode: "full-access" } as const;
    await connections.bindPlugin({
      userId: f.userId,
      pluginId,
      subject: { kind: "connection", agentConnectionId: agent },
      connection,
      widening: "parent-delegation",
    });
    const stored = () =>
      database
        .selectFrom("agentConnections")
        .select(["id", "grant", "accessMode", "parentConnectionId"])
        .where("pluginId", "=", pluginId)
        .where("revokedAt", "is", null)
        .executeTakeFirstOrThrow();
    const bound = await stored();
    expect(bound).toMatchObject({ ...connection, parentConnectionId: agent });
    expect(
      await database
        .selectFrom("agentAccessNotices")
        .select("id")
        .where("agentConnectionId", "=", AgentConnectionIdSchema.parse(bound.id))
        .execute(),
    ).toEqual([]);

    // The person's own task asks for exactly what is stored, which is what it holds too. It has
    // full access itself: no task gives a plugin a higher mode than its own.
    for (const [table, id] of [
      ["threads", f.threadId],
      ["runs", f.run.id],
    ] as const)
      await database
        .updateTable(table)
        .set({ accessMode: "full-access" })
        .where("id", "=", id as never)
        .execute();
    const ask = async () => {
      const proposed = (await service.propose({
        ownerUserId: f.userId,
        command: {
          type: "plugins.connection.set",
          idempotencyKey: randomUUID(),
          pluginId,
          connection,
        } as unknown as HostApiCommand,
        ask: { status: "ask", reason: "approval" },
        face: undefined,
        proposer: {
          kind: "run",
          name: "Claude Code",
          taskTitle: null,
          key: `task:${randomUUID()}` as ProposerLineageKey,
        },
        origin: { runId: f.run.id, threadId: f.threadId },
        callKey: randomUUID(),
      })) as { requestId: string };
      return proposed.requestId as never;
    };
    const gives = async (requestId: never) => (await store.requests.get(requestId))!.command!.gives;
    const freed =
      "This plugin would keep its access after you disconnect “Research”, which ends it now.";
    const pending = await ask();
    expect(await gives(pending)).toBe(freed);
    // The words say each value of it, and just those, so the card shows none of it as data.
    const shown = (await store.requests.get(pending))!;
    const lines = [
      "It still makes changes without asking you.",
      "It keeps everything you allow, except browsers made for other agents.",
      "“Everything” includes things added later.",
    ];
    expect(shown.command?.words).toEqual({
      lines,
      paths: ["/connection/accessMode", "/connection/grant/scope", "/pluginId"],
    });
    expect(commandRequestView(shown)).toMatchObject({ gives: freed, lines, rows: [] });

    // Its agent has less now, and so has the plugin. What is stored for the plugin stays.
    await connections.update(f.userId, {
      connectionId: agent,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: true, resources: [] },
      accessMode: "auto",
    });
    expect(await stored()).toEqual(bound);
    const restores = {
      gives: "It could also use everything you allow, except browsers made for other agents.",
      words: {
        lines: [
          "It can use and copy every sign-in in browsers you share, now and later.",
          "From now on it makes changes without asking you.",
          freed,
          "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to. On a phone, it sees the whole screen and taps as you, in every app.",
          "“Everything” includes things added later.",
        ],
      },
    };
    expect((await store.requests.get(await ask()))!.command).toMatchObject(restores);

    // The one that waited says the old words: a yes to those does nothing, and it is written anew.
    const act = vi.fn();
    await expect(
      service.approve(
        personActor(context),
        {
          requestId: pending,
          expectedRevision: (await store.requests.revision(pending))!,
          idempotencyKey: randomUUID(),
        },
        act,
        (proposal) => personActor(context, proposal),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "request-changed" });
    expect(act).not.toHaveBeenCalled();
    expect(await store.requests.get(pending)).toMatchObject({
      status: "pending",
      command: restores,
    });
    expect(await stored()).toEqual(bound);
  });

  it("refuses an approval of anything but the Request as the person reviewed it, and runs nothing", async ({
    storeFixture,
  }) => {
    const { store, ran, run, door, rename, service, context } = await setup(storeFixture);
    const proposed = await dispatchCommand(run, rename("Work"), door(run));
    const requestId = (proposed as { requestId: string }).requestId as never;
    const request = (await store.requests.get(requestId))!;
    const revision = (await store.requests.revision(requestId))!;
    const approveAt = (expectedRevision: string, id = requestId) =>
      service.approve(
        personActor(context),
        {
          requestId: id,
          expectedRevision,
          idempotencyKey: randomUUID(),
        },
        (person, approved) =>
          dispatchCommand(person, approved, { registry: door(run).registry }, context),
        (proposal) => personActor(context, proposal),
      );
    // A revision other than the one read: what the person was shown is not what is there now.
    await expect(approveAt(String(Number(revision) + 1))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(ran).toEqual([]);
    // Once the agent withdrew it, the card the person still holds approves nothing.
    await service.withdraw({
      ownerUserId: request.requestedBy,
      requestId,
      proposerKey: request.command!.proposer.key as ProposerLineageKey,
    });
    await expect(approveAt(revision)).rejects.toMatchObject({ code: "conflict" });
    expect(ran).toEqual([]);
  });

  it("reserves approval for the person and explains that policy to every agent", async ({
    storeFixture,
  }) => {
    const { f, store, ran, run, door, rename } = await setup(storeFixture);
    const proposed = await dispatchCommand(run, rename("Work"), door(run));
    const requestId = (proposed as { requestId: string }).requestId;
    const request = (await store.requests.get(requestId as never))!;
    const said = (error: unknown) => {
      const { code, message, reason, next, details } = error as OpensteerError;
      return JSON.stringify({ code, message, reason, next, details });
    };
    const approving = await dispatchCommand(
      run,
      {
        type: "request.command.approve",
        idempotencyKey: randomUUID(),
        requestId,
        expectedRevision: (await store.requests.revision(requestId as never))!,
        command: request.command!.command,
      } as unknown as HostApiCommand,
      door(run),
    ).catch(said);
    const nothing = await dispatchCommand(
      run,
      { type: "no.such.command", idempotencyKey: randomUUID() } as unknown as HostApiCommand,
      door(run),
    ).catch(said);
    expect(approving).not.toBe(nothing);
    expect(JSON.parse(approving as string)).toMatchObject({
      code: "forbidden",
      reason: "person-only",
    });
    // The same for a connected agent with everything, one with a selected grant, and an
    // automation; each is live, as a command it does hold shows.
    const connections = new AgentConnectionStore(storeFixture.database);
    const connected = async (grant: AgentGrant) => {
      const record = await connections.create({
        userId: f.userId,
        label: `Agent ${grant.scope}`,
        clientName: "Client",
        accessMode: "full-access",
        resource: "https://home.test/mcp",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant,
      });
      await connections.connect(record.id, { accessHash: randomUUID() });
      return {
        kind: "connection",
        key: `connection:${record.id}`,
        connectionId: record.id,
        userId: f.userId,
        accessMode: "full-access",
        grant,
        grantRevision: 1,
        agentConnection: {
          agentConnectionId: record.id,
          grant,
          grantRevision: 1,
          consentVersion: 2,
          accessMode: "full-access",
          bridgeSenders: null,
        },
      } as unknown as AgentCaller;
    };
    const triggers = new TriggerStore(storeFixture.database);
    const automation = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Morning plan",
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
      },
      script: { interpreter: null, text: "console.log('ok');" },
    });
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: f.userId,
      triggerId: automation.trigger.id,
      idempotencyKey: randomUUID(),
    });
    const thread = await store.getThreadForOwner(f.threadId, f.userId);
    const program = {
      kind: "program",
      key: `trigger:${occurrence.id}`,
      userId: f.userId,
      accessMode: "full-access",
      anchor: thread,
      program: { kind: "trigger", occurrenceId: occurrence.id },
    } as unknown as AgentCaller;
    const callers: [string, AgentCaller, HostApiCommand][] = [];
    for (const grant of [
      { scope: "everything" },
      { scope: "selected", tasks: false, resources: [] },
    ] as AgentGrant[]) {
      const caller = await connected(grant);
      const own = (caller as unknown as { connectionId: string }).connectionId;
      callers.push([
        `connection ${grant.scope}`,
        caller,
        {
          type: "connection.update",
          idempotencyKey: randomUUID(),
          connectionId: own,
          expectedRevision: 1,
          label: "Renamed",
        } as unknown as HostApiCommand,
      ]);
    }
    callers.push(["automation", program, rename("By the automation")]);
    for (const [name, caller, held] of callers) {
      const sent = await dispatchCommand(
        caller,
        {
          type: "request.command.approve",
          idempotencyKey: randomUUID(),
          requestId,
          expectedRevision: (await store.requests.revision(requestId as never))!,
          command: request.command!.command,
        } as unknown as HostApiCommand,
        door(caller),
      ).catch(said);
      const unknown = await dispatchCommand(
        caller,
        { type: "no.such.command", idempotencyKey: randomUUID() } as unknown as HostApiCommand,
        door(caller),
      ).catch(said);
      expect(sent, name).not.toBe(unknown);
      expect(JSON.parse(sent as string), name).toMatchObject({
        code: "forbidden",
        reason: "person-only",
      });
      // It is live: a command it holds is not read as missing.
      const holds = await dispatchCommand(caller, held, door(caller)).catch(said);
      expect(typeof holds === "string" ? JSON.parse(holds) : holds, name).not.toMatchObject({
        code: "not_found",
      });
    }
    expect(ran).toEqual([]);
    expect((await store.requests.get(requestId as never))!.status).toBe("pending");
  });

  it("never approves a command that carries a secret on the card; the person says they did it themselves", async ({
    storeFixture,
  }) => {
    const { f, store, service, ran, context, door, run } = await setup(storeFixture);
    const proposed = await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "harness.authentication.submit",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000000009",
        value: "sk-typed-by-the-agent",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "secret" },
      face: 0,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: null,
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    });
    const requestId = (proposed as { requestId: string }).requestId as never;
    const request = (await store.requests.get(requestId))!;
    const field = request.presentation.kind === "form" ? request.presentation.fields[0]! : null;
    expect(field?.choices?.map(({ value }) => value)).toEqual(["done-myself", "decline"]);
    await expect(
      service.approve(
        personActor(context),
        {
          requestId,
          expectedRevision: (await store.requests.revision(requestId))!,
          idempotencyKey: randomUUID(),
        },
        (person, approved) =>
          dispatchCommand(person, approved, { registry: door(run).registry }, context),
        (proposal) => personActor(context, proposal),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "command-needs-person-screen" });
    expect(ran).toEqual([]);
    // The person did it on its own screen and says so: the proposal itself never runs.
    await service.decline({
      requestId,
      expectedRevision: (await store.requests.revision(requestId))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["done-myself"] } },
    });
    const settled = (await store.requests.get(requestId))!;
    expect(settled.status).toBe("declined");
    // The person's statement, never evidence that it happened.
    expect(commandContinuation(settled)).toMatch(/the person says they did/iu);
    expect(commandContinuation(settled)).not.toMatch(/did what you proposed/u);
    expect(ran).toEqual([]);
  });

  it("answers the same proposal the person declined within a day as declined, opening nothing", async ({
    storeFixture,
  }) => {
    const { database, store, service, run, door, rename, f } = await setup(storeFixture);
    const ask = (name: string) => dispatchCommand(run, rename(name), door(run));
    const first = (await ask("Work")) as { requestId: string };
    await service.decline({
      requestId: first.requestId as never,
      expectedRevision: (await store.requests.revision(first.requestId as never))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["decline"] } },
    });
    const count = async () =>
      (
        await database
          .selectFrom("requests")
          .select("id")
          .where("command", "is not", null)
          .execute()
      ).length;
    const before = await count();
    // The same proposal again, by another call: the person's no, and nothing new.
    expect(await ask("Work")).toEqual({ status: "declined", requestId: first.requestId });
    expect(await count()).toBe(before);
    // Other arguments are another proposal, put to the person.
    const other = (await ask("Work, smaller")) as { status: string; requestId: string };
    expect(other).toMatchObject({ status: "pending", existing: false });
    await service.decline({
      requestId: other.requestId as never,
      expectedRevision: (await store.requests.revision(other.requestId as never))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["decline"] } },
    });
    // After a day the same proposal may be asked again.
    await database
      .updateTable("requests")
      .set({ resolvedAt: new Date(Date.now() - 25 * 60 * 60_000) })
      .where("id", "=", first.requestId as never)
      .execute();
    expect(await ask("Work")).toMatchObject({ status: "pending", existing: false });
  });

  it("closes a Run's proposals when the person stops it, and an approval after runs nothing", async ({
    storeFixture,
  }) => {
    const { f, database, store, ran, run, door, rename, approve } = await setup(storeFixture);
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", f.run.id)
      .execute();
    const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    const asked = (await store.requests.get(proposed.requestId as never))!;
    await store.enqueueRunnerControl({
      type: "run.interrupt",
      threadId: f.threadId,
      runId: f.run.id,
      requestedBy: f.userId,
      idempotencyKey: randomUUID(),
    });
    expect(await store.requests.get(proposed.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "run-ended",
    });
    await expect(approve(proposed.requestId, asked.command!.command)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(ran).toEqual([]);
  });

  it("refuses an automation's proposal once the automation is paused, and closes it", async ({
    storeFixture,
  }) => {
    const { f, database, store, service, ran, rename, approve } = await setup(storeFixture);
    const triggers = new TriggerStore(database);
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Morning plan",
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
      },
      script: { interpreter: null, text: "console.log('ok');" },
    });
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: f.userId,
      triggerId: created.trigger.id,
      idempotencyKey: randomUUID(),
    });
    // The occurrence's script is running: it is the one asking.
    await database
      .updateTable("triggerOccurrences")
      .set({ status: "running", startedAt: new Date() })
      .where("id", "=", occurrence.id)
      .execute();
    const command = rename("Work");
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command,
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "program",
        name: "Morning plan",
        taskTitle: null,
        key: `automation:${created.trigger.id}` as ProposerLineageKey,
      },
      origin: { occurrenceId: occurrence.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { requestId: string };
    const asked = (await store.requests.get(proposed.requestId as never))!;
    await database
      .updateTable("triggers")
      .set({ status: "paused" })
      .where("id", "=", created.trigger.id)
      .execute();
    await expect(approve(proposed.requestId, asked.command!.command)).rejects.toMatchObject({
      code: "forbidden",
      reason: "proposer-gone",
    });
    expect(ran).toEqual([]);
    expect(await store.requests.get(proposed.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  });

  it("re-admits your own agent's proposal as its task now: a lowered mode still asks, so it runs as the person", async ({
    storeFixture,
  }) => {
    const { f, database, store, ran, run, door, rename, approve } = await setup(storeFixture);
    const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    const asked = (await store.requests.get(proposed.requestId as never))!;
    await database
      .updateTable("threads")
      .set({ accessMode: "approval-required" })
      .where("id", "=", f.threadId)
      .execute();
    expect(await approve(proposed.requestId, asked.command!.command)).toMatchObject({
      status: "done",
    });
    expect(ran).toHaveLength(1);
  });

  it("has fixed answers and keeps no words: any answer is the plain decline, and the agent reads nothing typed", async ({
    storeFixture,
  }) => {
    const { f, store, service, run, door, rename } = await setup(storeFixture);
    const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    const request = (await store.requests.get(proposed.requestId as never))!;
    const field = request.presentation.kind === "form" ? request.presentation.fields[0]! : null;
    expect(field?.custom).toBe(false);
    await service.decline({
      requestId: proposed.requestId as never,
      expectedRevision: (await store.requests.revision(proposed.requestId as never))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["Here is the token: sk-123"] } },
    });
    const settled = (await store.requests.get(proposed.requestId as never))!;
    expect(settled.response).toEqual({ kind: "form", answers: { decision: ["decline"] } });
    expect(JSON.stringify(settled)).not.toContain("sk-123");
    expect(commandContinuation(settled)).not.toContain("sk-123");
    // I did it myself is an answer only where the card offers it.
    const other = (await dispatchCommand(run, rename("Other"), door(run))) as {
      requestId: string;
    };
    await service.decline({
      requestId: other.requestId as never,
      expectedRevision: (await store.requests.revision(other.requestId as never))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["done-myself"] } },
    });
    expect((await store.requests.get(other.requestId as never))!.response).toEqual({
      kind: "form",
      answers: { decision: ["decline"] },
    });
  });

  it("refuses an approval that adds anything to the proposal, before the Request changes", async ({
    storeFixture,
  }) => {
    const { store, ran, run, door, rename, approve } = await setup(storeFixture);
    const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    const asked = (await store.requests.get(proposed.requestId as never))!;
    const revision = await store.requests.revision(proposed.requestId as never);
    // An approval cannot add anything: it carries no command, and one that tries is refused by
    // the wire before the Request changes (D1).
    expect(
      hostApi["commands.dispatch"].payload.safeParse({
        type: "request.command.approve",
        idempotencyKey: randomUUID(),
        requestId: proposed.requestId,
        expectedRevision: revision,
        command: { ...asked.command!.command, set: { OTHER: "value" } },
      }).success,
    ).toBe(false);
    expect(ran).toEqual([]);
    expect((await store.requests.get(proposed.requestId as never))!.status).toBe("pending");
    expect(await store.requests.revision(proposed.requestId as never)).toBe(revision);
    // Approved, exactly the stored proposal runs.
    await approve(proposed.requestId, asked.command!.command);
    expect(ran).toHaveLength(1);
    const { idempotencyKey: _key, ...sent } = ran[0]!.command as unknown as Record<string, unknown>;
    expect(sent).toEqual({ ...asked.command!.command, type: "harness.rename" });
  });

  it("asks again when the same words now describe a different parsed command", async ({
    storeFixture,
  }) => {
    const { f, store, service, rename, ran, approve } = await setup(storeFixture);
    // A card written before names were trimmed. Neither the title nor its notes quote the new name.
    const asked = await service.propose({
      ownerUserId: f.userId,
      command: rename("  Work  "),
      ask: { status: "ask", reason: "mode" },
      face: 0,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: "Tidy up",
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    });
    if (asked.status !== "pending") throw new Error("Expected a pending rename");
    const before = (await store.requests.get(asked.requestId))!.command!;
    const revision = await store.requests.revision(asked.requestId);
    expect(before.command.name).toBe("  Work  ");
    await expect(approve(asked.requestId, {})).rejects.toMatchObject({ reason: "request-changed" });
    expect(ran).toEqual([]);
    expect(await store.requests.revision(asked.requestId)).not.toBe(revision);
    const after = (await store.requests.get(asked.requestId))!.command!;
    expect(after.sentence).toBe(before.sentence);
    expect(after.command.name).toBe("Work");
    expect(await approve(asked.requestId, {})).toMatchObject({ status: "done" });
    expect(ran).toHaveLength(1);
    expect(ran[0]!.command).toMatchObject(after.command);
  });

  it("checks its own words again at approval: changed since the person read them, the card is written anew and nothing runs", async ({
    storeFixture,
  }) => {
    const { f, store, service, ran, approve, context } = await setup(storeFixture);
    const connection = await new AgentConnectionStore(storeFixture.database).create({
      userId: f.userId,
      label: "Research",
      clientName: "Research client",
      accessMode: "auto",
      grant: { scope: "everything" },
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await new AgentConnectionStore(storeFixture.database).connect(connection.id, {
      accessHash: `research-${randomUUID()}`,
    });
    const command = {
      type: "connection.update",
      idempotencyKey: randomUUID(),
      connectionId: connection.id,
      expectedRevision: 1,
      accessMode: "full-access",
    } as unknown as HostApiCommand;
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command,
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: null,
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { requestId: string };
    const read = (await store.requests.get(proposed.requestId as never))!;
    expect(read.command!.notes).toEqual([
      { path: "/connectionId", name: "“Research”" },
      { path: "/accessMode", current: '"auto"' },
    ]);
    const shownRevision = (await store.requests.revision(proposed.requestId as never))!;
    // The connection's mode changes after the person read the card.
    await storeFixture.database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", connection.id)
      .execute();
    await expect(
      service.approve(
        personActor(context),
        {
          requestId: proposed.requestId as never,
          expectedRevision: shownRevision,
          idempotencyKey: randomUUID(),
        },
        async () => {
          throw new Error("Nothing may run");
        },
        (proposal) => personActor(context, proposal),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "request-changed" });
    expect(ran).toEqual([]);
    const refreshed = (await store.requests.get(proposed.requestId as never))!;
    expect(refreshed.status).toBe("pending");
    expect(refreshed.command!.notes).toEqual([
      { path: "/connectionId", name: "“Research”" },
      { path: "/accessMode", current: '"approval-required"' },
    ]);
    expect(await store.requests.revision(proposed.requestId as never)).not.toBe(shownRevision);
    // Read again, it can be approved.
    expect(await approve(proposed.requestId, refreshed.command!.command)).toMatchObject({
      status: "done",
    });
  });

  async function commitSignIn(
    { f, store, service }: Awaited<ReturnType<typeof setup>>,
    connectionSlot = "primary",
  ) {
    const catalog = HarnessInstanceCatalogSchema.parse({
      driverKind: f.harnessInstance.driverKind,
      harnessInstanceId: f.harnessInstance.id,
      status: "ready",
      setupMethods: [],
      connections: [
        {
          connectionSlot,
          authKind: "subscription",
          status: "connected",
          label: "Subscription",
          logoutSupported: true,
        },
      ],
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: f.harnessInstance.driverKind,
      },
      models: [
        {
          displayName: "Model",
          isDefault: true,
          modelId: "sample",
          providerId: "openai",
          options: [],
        },
      ],
    });
    await store.recordHarnessCatalogs({
      environmentId: f.environmentId,
      catalogs: [catalog],
      expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
    });
    await service.actions.observeAccounts(catalog.harnessInstanceId);
  }

  it("closes old account proof proposals at approval and leaves resume available as an ask", async ({
    storeFixture,
  }) => {
    const { f, store, run, door, approve, ran } = await setup(storeFixture);
    for (const type of ["personal.accountLink.approve", "personal.accountLink.complete"] as const) {
      const { command: sample } = sampleCommand(type);
      const command = hostApi["commands.dispatch"].payload.parse({
        ...sample,
        idempotencyKey: randomUUID(),
        ...(sample.type === "personal.accountLink.approve"
          ? {
              challenge: {
                ...sample.challenge,
                challengeCredential: "olc_" + "x".repeat(43),
                authorityEnvelope: {
                  ...sample.challenge.authorityEnvelope,
                  document: {
                    ...sample.challenge.authorityEnvelope.document,
                    canonicalOrigin: "https://example.test",
                  },
                },
              },
            }
          : {}),
      });
      const entry = door(run);
      await expect(dispatchCommand(run, command, entry)).rejects.toMatchObject({
        code: "forbidden",
        reason: "person-only",
      });
      // Start at the proposal writer to simulate a request saved under the
      // older admission rule. The current rule must be checked again on tap.
      const legacy = await entry.propose!(run, command, { status: "ask", reason: "identity" }, 0);
      if (legacy.status !== "pending") throw new Error("Expected a saved approval");
      await expect(approve(legacy.requestId, {})).rejects.toMatchObject({
        reason: "proposer-gone",
      });
      expect(await store.requests.get(RequestIdSchema.parse(legacy.requestId))).toMatchObject({
        status: "cancelled",
        cancellationReason: "authority-revoked",
        requestedBy: f.userId,
      });
    }
    expect(
      await dispatchCommand(
        run,
        { type: "personal.accountLink.resume", idempotencyKey: randomUUID() },
        door(run),
      ),
    ).toMatchObject({ status: "pending" });
    expect(ran).toHaveLength(0);
  });

  it("settles a legacy code submission only after the account read confirms readiness", async ({
    storeFixture,
  }) => {
    const home = await setup(storeFixture);
    const { f, store, service, context, registry } = home;
    const submit = (harnessInstanceId: string, value?: string) =>
      ({
        type: "harness.authentication.submit",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId,
        ...(value ? { value } : {}),
      }) as unknown as HostApiCommand;
    const ask = (harnessInstanceId: string, callKey: string) =>
      service.propose({
        ownerUserId: f.userId,
        command: submit(harnessInstanceId, "typed-by-the-agent"),
        ask: { status: "ask", reason: "secret" },
        face: 0,
        proposer: {
          kind: "run",
          name: "Claude Code",
          taskTitle: null,
          key: `task:${f.threadId}` as ProposerLineageKey,
        },
        origin: { runId: f.run.id, threadId: f.threadId },
        callKey,
      }) as Promise<{ status: string; requestId: string }>;
    const mineKey = randomUUID();
    const mine = (await ask(f.harnessInstance.id, mineKey)).requestId;
    const another = (await ask("hin_00000000-0000-4000-8000-000000000072", randomUUID())).requestId;
    // The person's own command, through the door the person's apps use: the same command, with
    // the value only they type.
    const door = {
      registry,
      afterPerson: (
        actor: PersonActor,
        command: HostApiCommand,
        result: import("@opensteer/protocol").HostApiCommandOutput,
      ) => service.settleDoneByPerson(actor.userId, command, result),
    };
    const personalSubmit = submit(f.harnessInstance.id, "the-persons-value");
    const handler = vi
      .fn()
      .mockResolvedValueOnce({
        type: personalSubmit.type,
        environmentStatus: "connected",
        authentication: { status: "failed", detail: "Try again" },
      })
      .mockResolvedValueOnce({
        type: personalSubmit.type,
        environmentStatus: "connected",
        authentication: { status: "ready" },
      });
    door.registry = {
      ...registry,
      "harness.authentication.submit": { accepts: "person", run: handler },
    } as CommandRegistry;
    await dispatchCommand(personActor(context), personalSubmit, door, context);
    expect((await store.requests.get(mine as never))?.status).toBe("pending");
    await dispatchCommand(
      personActor(context),
      { ...personalSubmit, idempotencyKey: randomUUID() } as HostApiCommand,
      door,
      context,
    );
    expect(handler).toHaveBeenCalledTimes(2);
    expect((await store.requests.get(mine as never))?.status).toBe("pending");
    await commitSignIn(home);
    const done = (await store.requests.get(mine as never))!;
    expect(done.status).toBe("fulfilled");
    expect(JSON.stringify(done)).not.toContain("the-persons-value");
    expect(commandContinuation(done)).toMatch(/Opensteer verified the requested change/u);
    // Another proposal of another thing stays waiting.
    expect((await store.requests.get(another as never))!.status).toBe("pending");
    // The proposing call again reads what became of it: done by the person, not declined.
    expect(await ask(f.harnessInstance.id, mineKey)).toEqual({
      status: "done-by-person",
      requestId: mine,
    });
  });

  it("keeps sign-in pending through approval, challenge and failure until the exact account is ready", async ({
    storeFixture,
  }) => {
    const home = await setup(storeFixture);
    const { f, store, run, door, service, approve, ran } = home;
    const type = "harness.authentication.begin" as const;
    const target = { environmentId: f.environmentId, harnessInstanceId: f.harnessInstance.id };
    await store.recordHarnessCatalogs({
      environmentId: f.environmentId,
      expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
      catalogs: [
        {
          driverKind: f.harnessInstance.driverKind,
          harnessInstanceId: target.harnessInstanceId,
          models: [],
          status: "authentication-required",
          subProviders: [],
          detail: "Sign in",
          connections: [],
          setupMethods: [
            {
              kind: "device-code",
              methodId: "subscription",
              label: "Subscription",
              connectionSlot: "primary",
            },
          ],
        },
      ],
    });
    const proposal = { type, ...target, idempotencyKey: randomUUID() };
    const proposed = await dispatchCommand(run, proposal as HostApiCommand, door(run));
    if (proposed.status !== "pending") throw new Error("Expected a personal sign-in request");
    const request = () => store.requests.get(proposed.requestId as never);
    const pending = (await request())?.command;
    expect(pending?.command).toEqual({ type, ...target });
    expect(pending?.gives).toContain("account you choose");
    await expect(approve(proposed.requestId, {})).rejects.toMatchObject({
      reason: "command-needs-person-screen",
    });
    expect(ran).toHaveLength(0);
    const begin = { ...proposal, methodId: "subscription", connectionSlot: "primary" };
    await service.settleDoneByPerson(f.userId, begin, {
      type,
      environmentStatus: "connected",
      authentication: {
        status: "pending",
        challenge: {
          kind: "device-code",
          verificationUrl: "https://example.test/signin",
          userCode: "KEEP-LOCAL",
        },
      },
    });
    expect(JSON.stringify(await request())).not.toContain("KEEP-LOCAL");
    expect((await request())?.status).toBe("pending");
    await service.settleDoneByPerson(f.userId, begin, {
      type,
      environmentStatus: "connected",
      authentication: { status: "failed", detail: "Expired" },
    });
    await service.actions.observeAccounts(createId("harnessInstance"));
    await service.actions.observeAccounts(target.harnessInstanceId);
    expect((await request())?.status).toBe("pending");
    await commitSignIn(home);
    expect((await request())?.status).toBe("fulfilled");
    const revision = await store.requests.revision(proposed.requestId as never);
    await service.actions.observeAccounts(target.harnessInstanceId);
    expect(await store.requests.revision(proposed.requestId as never)).toBe(revision);
  });

  it("requires a slot for an ambiguous account, preserves pending replays, and settles only the slot that signed in", async ({
    storeFixture,
  }) => {
    const home = await setup(storeFixture);
    const { f, store, run, door, commandStore } = home;
    const target = { environmentId: f.environmentId, harnessInstanceId: f.harnessInstance.id };
    const type = "harness.authentication.begin";
    const propose = (connectionSlot?: string) =>
      dispatchCommand(
        run,
        {
          type,
          ...target,
          idempotencyKey: randomUUID(),
          ...(connectionSlot ? { connectionSlot } : {}),
        } as HostApiCommand,
        door(run),
      );
    await store.recordHarnessCatalogs({
      environmentId: f.environmentId,
      expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
      catalogs: [
        {
          driverKind: f.harnessInstance.driverKind,
          harnessInstanceId: target.harnessInstanceId,
          models: [],
          status: "authentication-required",
          subProviders: [],
          detail: "Sign in",
          connections: [],
          setupMethods: ["primary", "secondary"].map((connectionSlot) => ({
            kind: "device-code" as const,
            connectionSlot,
            methodId: connectionSlot,
            label: connectionSlot,
          })),
        },
      ],
    });
    await expect(propose()).rejects.toMatchObject({ reason: "sign-in-unavailable" });
    await expect(propose("unknown")).rejects.toMatchObject({ reason: "sign-in-unavailable" });
    const first = await propose("primary");
    const other = await propose("secondary");
    if (first.status !== "pending" || other.status !== "pending")
      throw new Error("Expected both sign-in goals");
    expect(first.requestId).not.toBe(other.requestId);
    await store.discardHarnessCatalog(target.environmentId, target.harnessInstanceId);
    expect(await propose("primary")).toMatchObject({
      status: "pending",
      requestId: first.requestId,
      existing: true,
    });
    await commitSignIn(home);
    expect((await store.requests.get(RequestIdSchema.parse(first.requestId)))?.status).toBe(
      "fulfilled",
    );
    expect((await store.requests.get(RequestIdSchema.parse(other.requestId)))?.status).toBe(
      "pending",
    );
    await commandStore.withdraw({
      ownerUserId: f.userId,
      requestId: RequestIdSchema.parse(other.requestId),
      proposerKey: `task:${f.threadId}`,
    });
    const settle = vi.spyOn(commandStore, "settleDoneByPerson");
    await commitSignIn(home, "secondary");
    expect(settle).not.toHaveBeenCalled();
  });

  it("sees a catalog committed during ask creation and recovers a commit missed before a restart", async ({
    storeFixture,
  }) => {
    const { f, store, database, service, commandStore, run, door } = await setup(storeFixture);
    const target = { environmentId: f.environmentId, harnessInstanceId: f.harnessInstance.id };
    const command = { type: "harness.authentication.begin", ...target } as const;
    const propose = () =>
      dispatchCommand(
        run,
        { ...command, idempotencyKey: randomUUID() } as HostApiCommand,
        door(run),
      );
    const save = async (ready: boolean) => {
      const catalog = HarnessInstanceCatalogSchema.parse({
        driverKind: f.harnessInstance.driverKind,
        harnessInstanceId: target.harnessInstanceId,
        setupMethods: [
          {
            kind: "device-code",
            label: "Subscription",
            connectionSlot: "primary",
            methodId: "device",
          },
        ],
        ...(ready
          ? {
              status: "ready",
              connections: [
                {
                  connectionSlot: "primary",
                  authKind: "subscription",
                  label: "Subscription",
                  logoutSupported: true,
                  status: "connected",
                },
              ],
              continuationIdentity: {
                continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
                driverKind: f.harnessInstance.driverKind,
              },
              models: [
                {
                  displayName: "Model",
                  isDefault: true,
                  modelId: "sample",
                  providerId: "openai",
                  options: [],
                },
              ],
            }
          : { status: "authentication-required", detail: "Sign in", models: [] }),
      });
      await store.recordHarnessCatalogs({
        environmentId: f.environmentId,
        catalogs: [catalog],
        expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
      });
      return catalog;
    };
    await save(false);
    const open = commandStore.open.bind(commandStore);
    vi.spyOn(commandStore, "open").mockImplementationOnce(async (input) => {
      const ready = await save(true);
      await service.actions.observeAccounts(ready.harnessInstanceId);
      return open(input);
    });
    expect(await propose()).toMatchObject({ status: "done-by-person" });
    expect(await propose()).toMatchObject({
      status: "done",
      output: { status: "ready", observedAt: expect.any(String) },
    });
    await save(false);
    const waiting = await propose();
    if (waiting.status !== "pending") throw new Error("Expected a pending sign-in");
    await save(true);
    const requests = new RequestStore(database);
    await requests.seedPendingUnifiedAsks();
    const restart = new CommandRequestService({
      database,
      requests,
      store: new CommandRequestStore(database, requests),
    });
    await restart.actions.recoverActions();
    expect((await requests.get(RequestIdSchema.parse(waiting.requestId)))?.status).toBe(
      "fulfilled",
    );
    expect(requests.pendingActions("harness.authentication.begin")).toHaveLength(0);

    // A local ready check cannot erase a more specific failure from a Run.
    const ask = {
      requestedBy: f.userId,
      originatingThreadId: f.threadId,
      harnessInstanceId: target.harnessInstanceId,
      harnessLabel: "Test account",
      harnessId: f.harnessInstance.driverKind,
    };
    await store.requests.createHomeAuthRequest({
      ...ask,
      callId: randomUUID(),
      authReason: "usage-limit",
    });
    expect(await propose()).toMatchObject({ status: "done", output: { status: "ready" } });
    const warning = (await store.requests.createHomeAuthRequest({
      ...ask,
      callId: randomUUID(),
      authReason: "signed-out",
    }))!;
    const refused = await propose();
    if (refused.status !== "pending") throw new Error("Expected a waitable sign-in");
    await service.actions.observeAccounts(target.harnessInstanceId);
    const requestId = RequestIdSchema.parse(refused.requestId);
    expect((await store.requests.get(requestId))?.status).toBe("pending");
    await store.requests.settleHomeAuthForHarness(target.harnessInstanceId, {
      threadId: f.threadId,
      switchedToHarnessLabel: "Another engine",
    });
    expect((await store.requests.get(warning.request.id))?.status).toBe("fulfilled");
    // Switching a task to another account cannot prove this one works, even
    // when no warning is left on the Home and a restart reloads the catalog.
    const switched = new RequestStore(database);
    await switched.seedPendingUnifiedAsks();
    expect(switched.mayNeedHomeAuth(target.harnessInstanceId)).toBe(true);
    const afterSwitch = new CommandRequestService({
      database,
      requests: switched,
      store: new CommandRequestStore(database, switched),
    });
    await save(true);
    await afterSwitch.actions.recoverActions();
    expect((await switched.get(requestId))?.status).toBe("pending");
    expect(await propose()).toMatchObject({ status: "pending", requestId });
    // A fresh goal must reach the same conclusion without reusing the old card.
    const another = await dispatchCommand(
      run,
      { ...command, connectionSlot: "primary", idempotencyKey: randomUUID() } as HostApiCommand,
      door(run),
    );
    if (another.status !== "pending") throw new Error("Expected another sign-in request");
    expect(another.requestId).not.toBe(requestId);
    await switched.settleHomeAuthForHarness(target.harnessInstanceId);
    expect(switched.mayNeedHomeAuth(target.harnessInstanceId)).toBe(false);
    await service.actions.observeAccounts(target.harnessInstanceId);
    expect((await store.requests.get(requestId))?.status).toBe("fulfilled");
    expect((await store.requests.get(RequestIdSchema.parse(another.requestId)))?.status).toBe(
      "fulfilled",
    );
    expect(await propose()).toMatchObject({ status: "done", output: { status: "ready" } });

    // Account removal can also win the race before the new Request is indexed.
    await save(false);
    vi.spyOn(commandStore, "open").mockImplementationOnce(async (input) => {
      await database
        .updateTable("harnessInstances")
        .set({ removedAt: new Date() })
        .where("id", "=", target.harnessInstanceId)
        .execute();
      await service.actions.observeAccounts();
      return open(input);
    });
    expect(await propose()).toMatchObject({ status: "closed" });
    expect(store.requests.pendingActions("harness.authentication.begin")).toHaveLength(0);
  });

  it("observes the selected interface independently of the command, closes obsolete choices and never treats a review as approval", async ({
    storeFixture,
  }) => {
    const build = (): UiBuild => ({
      used: true,
      buildId: `uib_${randomUUID()}`,
      compatible: true,
      platform: "web",
      hostApiVersion: 1,
      author: { kind: "person" },
      createdAt: new Date().toISOString(),
      fileCount: 1,
      sizeBytes: 12,
    });
    const one = build(),
      two = build(),
      three = build();
    const web: UiState["platforms"]["web"] = {
      active: one,
      builds: [one, two, three],
    };
    const interfaces = async (): Promise<UiState> => ({
      hostApiVersion: 1,
      sourceRevision: null,
      platforms: { web, mobile: { active: null, builds: [] } },
    });
    const { store, commandStore, database, run, door, service, approve } = await setup(
      storeFixture,
      { interfaces },
    );
    const propose = (goal: UiBuild | null, delivery: "hold" | "notify" | "return") =>
      dispatchCommand(
        run,
        {
          type: "ui.activate",
          platform: "web",
          buildId: goal?.buildId ?? null,
          expectedActiveBuildId: web.active?.buildId ?? null,
          idempotencyKey: randomUUID(),
        },
        door(run, undefined, delivery),
      );
    const first = await propose(two, "notify");
    if (first.status !== "pending") throw new Error("Expected interface review");
    const id = RequestIdSchema.parse(first.requestId);
    expect(await store.requests.get(id)).toMatchObject({
      presentation: {
        kind: "form",
        fields: [{ prompt: "Continue in Opensteer, or choose Not now." }],
      },
      command: {
        secretPaths: ["confirmation"],
        editor: { screen: "general-settings" },
        gives: expect.stringContaining("your Opensteer session"),
      },
    });
    await expect(approve(id, {})).rejects.toMatchObject({
      reason: "command-needs-person-screen",
      message: "Complete this on its own screen in Opensteer.",
    });
    await service.actions.observeInterfaces();
    expect((await store.requests.get(id))?.status).toBe("pending");
    web.active = two;
    await service.actions.observeInterfaces();
    expect((await store.requests.get(id))?.status).toBe("fulfilled");
    expect(await propose(two, "hold")).toMatchObject({
      status: "done",
      output: { buildId: two.buildId, compatible: true },
    });
    const stale = await propose(one, "notify");
    const pruned = await propose(three, "return");
    if (stale.status !== "pending" || pruned.status !== "pending")
      throw new Error("Expected reviews");
    web.builds = [one, two];
    await service.actions.observeInterfaces();
    expect(await store.requests.get(RequestIdSchema.parse(pruned.requestId))).toMatchObject({
      status: "cancelled",
      cancellationReason: "resource-deleted",
    });
    web.active = null;
    await service.actions.observeInterfaces();
    const obsolete = await store.requests.get(RequestIdSchema.parse(stale.requestId));
    expect(obsolete).toMatchObject({ status: "cancelled", cancellationReason: "resource-deleted" });
    expect(commandContinuation(obsolete!)).toContain("target changed");
    const deliveries = await database
      .selectFrom("requestContinuations")
      .select("requestId")
      .execute();
    expect(deliveries.map((row) => row.requestId).sort()).toEqual([id, stale.requestId].sort());
    const open = commandStore.open.bind(commandStore);
    vi.spyOn(commandStore, "open").mockImplementationOnce((input) => {
      web.active = one;
      return open(input);
    });
    expect(await propose(one, "hold")).toMatchObject({ status: "done-by-person" });
    expect(commandStore.pendingActions("ui.activate")).toHaveLength(0);
  });

  async function seedMailPlugin(
    { f, database }: Awaited<ReturnType<typeof setup>>,
    pluginId: string,
    originConnectionId: string | null = null,
  ) {
    const now = new Date();
    await database.transaction().execute(async (tx) => {
      await tx
        .insertInto("plugins")
        .values({
          id: pluginId,
          ownerId: f.userId,
          name: "Mail",
          source: { kind: "app", computerId: f.runnerId },
          namespace: null,
          description: null,
          threadId: null,
          runId: null,
          creationKey: null,
          activeVersion: 1,
          activeVersionBase: null,
          originConnectionId,
          latestVersion: 1,
          createdAt: now,
          updatedAt: now,
        })
        .execute();
      await tx
        .insertInto("pluginVersions")
        .values({
          pluginId,
          version: 1,
          pages: { sha256: "0".repeat(64), sizeBytes: 10 },
          pageSource: "pages",
          server: null,
          sandbox: null,
          packageDigest: null,
          packageFormat: null,
          packageManifest: null,
          createdByRun: null,
          publishCallerKey: null,
          publishKey: null,
          createdAt: now,
          prunedAt: null,
        })
        .execute();
    });
  }

  it("observes only the requested webhook becoming active, including across restart", async ({
    storeFixture,
  }) => {
    const pluginId = `plg_${randomUUID()}`;
    const hooks: { id: string; status: "active" | "setup-required" }[] = [
      { id: "already", status: "active" },
      { id: "inbox", status: "setup-required" },
      { id: "removed", status: "setup-required" },
      { id: "decline", status: "setup-required" },
    ];
    const pluginWebhooks = vi.fn<NonNullable<ActionReaders["pluginWebhooks"]>>(
      async (_owner, id) => (id === pluginId ? hooks : []),
    );
    const home = await setup(storeFixture, { pluginWebhooks });
    const { f, store, database, run, door, service, approve, ran } = home;
    await seedMailPlugin(home, pluginId);
    const goal = { type: "plugins.webhook.setup.complete", pluginId, webhookId: "inbox" } as const;
    const propose = (webhookId: string) =>
      dispatchCommand(
        run,
        { ...goal, webhookId, idempotencyKey: randomUUID() } as HostApiCommand,
        door(run),
      );
    expect(await propose("already")).toMatchObject({
      status: "done",
      output: { webhookId: "already", status: "active" },
    });
    await expect(propose("missing")).rejects.toMatchObject({ code: "not_found" });
    const local = {
      ...goal,
      revision: "local-revision",
      state: { chosen: "local-state" },
      secret: "local-secret",
      idempotencyKey: randomUUID(),
    };
    await expect(dispatchCommand(run, local, door(run))).rejects.toMatchObject({
      code: "bad_request",
    });
    const pending = async (webhookId: string) => {
      const answer = await propose(webhookId);
      if (answer.status !== "pending") throw new Error("Expected a webhook setup Request");
      return RequestIdSchema.parse(answer.requestId);
    };
    const id = await pending("inbox");
    const proposed = (await store.requests.get(id))?.command;
    expect(proposed?.command).toEqual(goal);
    expect(proposed?.gives).toContain("receive events");
    await expect(approve(id, {})).rejects.toMatchObject({ reason: "command-needs-person-screen" });
    expect(ran).toHaveLength(0);
    await service.settleDoneByPerson(f.userId, local);
    expect((await store.requests.get(id))?.status).toBe("pending");
    const removed = await pending("removed");
    hooks.splice(2, 1);
    await service.actions.observePlugins();
    expect(await store.requests.get(removed)).toMatchObject({
      status: "cancelled",
      cancellationReason: "resource-deleted",
    });
    const declined = await pending("decline");
    await service.decline({
      requestId: declined,
      expectedRevision: (await store.requests.revision(declined))!,
      resolvedBy: f.userId,
      response: { kind: "choice", optionId: "decline" },
    });
    expect(await propose("decline")).toEqual({ status: "declined", requestId: declined });
    expect((await store.requests.get(id))?.status).toBe("pending");
    hooks[1]!.status = "active";
    const requests = new RequestStore(database);
    await requests.seedPendingUnifiedAsks();
    const restart = new CommandRequestService({
      database,
      requests,
      store: new CommandRequestStore(database, requests),
      pluginWebhooks,
    });
    await restart.actions.recoverActions();
    await restart.settleDoneByPerson(f.userId, local);
    const settled = await requests.get(id);
    expect(settled?.status).toBe("fulfilled");
    expect(JSON.stringify(settled)).not.toMatch(/local-(revision|state|secret)/);
    expect(requests.pendingActions(goal.type)).toHaveLength(0);
    expect(
      await database
        .selectFrom("requestContinuations")
        .select("requestId")
        .where("requestId", "=", id)
        .execute(),
    ).toHaveLength(1);
  });

  it("requires a fresh reviewed link to the requested plugin, requirement and scope, and retains no account or consent", async ({
    storeFixture,
  }) => {
    const pluginId = `plg_${randomUUID()}`;
    const links = [
      { requirement: "mail", scope: "user" as const, linkedAt: Date.now() - 10000 },
      { requirement: "mailbox", scope: "app" as const, linkedAt: Date.now() - 10000 },
    ];
    const pluginLinks = vi.fn<NonNullable<ActionReaders["pluginLinks"]>>(async (_owner, id) =>
      id === pluginId ? links : [],
    );
    const onObservationError = vi.fn();
    const home = await setup(storeFixture, { pluginLinks, onObservationError });
    const { f, store, database, run, door, service, approve, commandStore } = home;
    await seedMailPlugin(home, pluginId);
    const goal = {
      type: "plugins.account.link",
      pluginId,
      requirement: "mail",
      scope: "user",
    } as const;
    const command = { ...goal, idempotencyKey: randomUUID() } as Extract<
      HostApiCommand,
      { type: "plugins.account.link" }
    >;
    await expect(
      dispatchCommand(run, { ...command, scope: "app" } as HostApiCommand, door(run)),
    ).rejects.toMatchObject({ reason: "plugin-account-unavailable" });
    // Losing the engine after insertion must return the outstanding Request.
    const unavailable = new Error("Plugin engine restarting");
    pluginLinks.mockResolvedValueOnce(links).mockRejectedValueOnce(unavailable);
    const proposal = await dispatchCommand(run, command, door(run));
    if (proposal.status !== "pending") throw new Error("Expected a link request");
    expect(onObservationError).toHaveBeenCalledWith(unavailable);
    const id = RequestIdSchema.parse(proposal.requestId);
    const current = () => store.requests.get(id);
    expect((await current())?.command?.command).toEqual(goal);
    await expect(approve(id, {})).rejects.toMatchObject({ reason: "command-needs-person-screen" });
    const since = (await current())?.command?.observeSince;
    if (since === undefined) throw new Error("Missing the start of the observation");
    // A prior review in the same millisecond cannot prove a new link.
    links[0]!.linkedAt = since;
    links[1]!.linkedAt = since + 1;
    await service.actions.observePlugin(pluginId);
    await service.actions.observePlugin("another");
    await service.settleDoneByPerson(f.userId, command);
    expect((await current())?.status).toBe("pending");
    links[0]!.linkedAt = since + 1;
    await Promise.all([service.actions.observePlugins(), service.actions.observePlugin(pluginId)]);
    expect((await current())?.status).toBe("fulfilled");
    expect(
      await database
        .selectFrom("requestContinuations")
        .select("requestId")
        .where("requestId", "=", id)
        .execute(),
    ).toHaveLength(1);
    const open = commandStore.open.bind(commandStore);
    vi.spyOn(commandStore, "open").mockImplementationOnce((input) => {
      links[0]!.linkedAt = input.part.observeSince! + 1;
      return open(input);
    });
    expect(
      await dispatchCommand(run, { ...command, idempotencyKey: randomUUID() }, door(run)),
    ).toMatchObject({ status: "done-by-person" });
    expect(commandStore.pendingActions(goal.type)).toHaveLength(0);
    links[0]!.linkedAt = Date.now() - 10000;
    const repeated = { ...command, idempotencyKey: randomUUID() };
    const obsolete = await dispatchCommand(run, repeated, door(run));
    if (obsolete.status !== "pending") throw new Error("Expected a link request");
    const gone = RequestIdSchema.parse(obsolete.requestId);
    pluginLinks.mockRejectedValueOnce(unavailable);
    await expect(service.actions.observePlugin(pluginId)).rejects.toBe(unavailable);
    expect((await store.requests.get(gone))?.status).toBe("pending");
    links.shift();
    expect(await dispatchCommand(run, repeated, door(run))).toMatchObject({
      status: "closed",
      requestId: gone,
    });
    expect(await store.requests.get(gone)).toMatchObject({
      status: "cancelled",
      cancellationReason: "resource-deleted",
    });
  });

  it("returns the committed request ID even when rereading the receipt fails", async ({
    storeFixture,
  }) => {
    const onObservationError = vi.fn();
    const { store, commandStore, run, door } = await setup(storeFixture, { onObservationError });
    const unavailable = new Error("Request read interrupted after commit");
    const open = commandStore.open.bind(commandStore);
    const opened = vi.spyOn(commandStore, "open").mockImplementationOnce(async (input) => {
      const result = await open(input);
      vi.spyOn(store.requests, "get").mockRejectedValueOnce(unavailable);
      return result;
    });
    const command = { type: "browser.source.pair", idempotencyKey: randomUUID() } as const;
    const first = await dispatchCommand(run, command, door(run));
    if (first.status !== "pending") throw new Error("Expected a pairing request");
    expect(onObservationError).toHaveBeenCalledWith(unavailable);
    expect(await dispatchCommand(run, command, door(run))).toMatchObject({
      status: "pending",
      requestId: first.requestId,
    });
    expect(opened).toHaveBeenCalledTimes(1);
    expect(commandStore.pendingActions(command.type)).toEqual([first.requestId]);
  });

  it("settles Chrome pairing on an active profile, and a repair only for the named source, including after restart", async ({
    storeFixture,
  }) => {
    const { f, store, database, run, door, service, approve } = await setup(storeFixture);
    const sources = new BrowserSourceStore(database);
    const origin = "https://chrome.home.test";
    const hash = () => createHash("sha256").update(randomUUID()).digest("hex");
    const pair = async () => {
      const codeHash = hash();
      await sources.createPairing({
        ownerId: f.userId,
        caller: { sessionId: null, onThisMac: true },
        codeHash,
        expiresAt: new Date(Date.now() + 60000),
        canonicalOrigin: origin,
        remoteOrigin: null,
        remoteGeneration: null,
        pairingId: randomUUID(),
      });
      const tokenHash = hash();
      return async (
        replaces: {
          sourceId: import("@opensteer/core").BrowserSourceId;
          tokenHash: string;
        } | null = null,
      ) => ({
        ...(await sources.consumePairing({
          codeHash,
          tokenHash,
          origin,
          routeGeneration: null,
          replaces,
          name: "Chrome",
        })),
        tokenHash,
      });
    };
    const first = await (await pair())();
    const command = { type: "browser.source.pair", idempotencyKey: randomUUID() } as const;
    const proposal = await dispatchCommand(run, command, door(run));
    if (proposal.status !== "pending") throw new Error("Expected a pairing request");
    const id = RequestIdSchema.parse(proposal.requestId);
    await expect(approve(id, {})).rejects.toMatchObject({ reason: "command-needs-person-screen" });
    const consume = await pair();
    await service.settleDoneByPerson(f.userId, command);
    expect(await store.requests.get(id)).toMatchObject({
      status: "pending",
      command: { secretPaths: ["pairing"], editor: { screen: "chrome" } },
    });
    await consume();
    await service.actions.observeChrome();
    expect((await store.requests.get(id))?.status).toBe("fulfilled");
    const repair = await dispatchCommand(
      run,
      { ...command, replaceSourceId: first.id, idempotencyKey: randomUUID() },
      door(run),
    );
    if (repair.status !== "pending") throw new Error("Expected a repair request");
    const repairId = RequestIdSchema.parse(repair.requestId);
    await (
      await pair()
    )();
    await service.actions.observeChrome();
    expect((await store.requests.get(repairId))?.status).toBe("pending");
    // Desktop does not name a replacement when creating a pairing. The
    // extension proves the old source only when the pairing is consumed.
    const replacement = await (await pair())({ sourceId: first.id, tokenHash: first.tokenHash });
    const requests = new RequestStore(database);
    await requests.seedPendingUnifiedAsks();
    const restart = new CommandRequestService({
      database,
      requests,
      store: new CommandRequestStore(database, requests),
    });
    await restart.actions.recoverActions();
    expect((await requests.get(repairId))?.status).toBe("fulfilled");
    expect(requests.pendingActions(command.type)).toHaveLength(0);
    const reconnect = await dispatchCommand(
      run,
      { ...command, replaceSourceId: replacement.id, idempotencyKey: randomUUID() },
      door(run),
    );
    if (reconnect.status !== "pending") throw new Error("Expected an offline profile");
    await sources.recordAuthenticatedHello({
      sourceId: replacement.id,
      extensionVersion: "1.0.0",
      extensionInstallType: "normal",
    });
    await service.actions.observeChrome();
    expect((await store.requests.get(RequestIdSchema.parse(reconnect.requestId)))?.status).toBe(
      "fulfilled",
    );
  });

  it("settles a chat identity on a verified message, never on issuing a code", async ({
    storeFixture,
  }) => {
    const { f, store, database, run, door, service, approve } = await setup(storeFixture);
    const bridge = await storeFixture.createBridgeFixture("request-link", { linkOwner: false });
    const accountId = bridge.configured.account.id;
    const command = { type: "channel.me.link", accountId, idempotencyKey: randomUUID() } as const;
    const proposal = await dispatchCommand(run, command, door(run));
    if (proposal.status !== "pending") throw new Error("Expected a chat link request");
    const id = RequestIdSchema.parse(proposal.requestId);
    await expect(approve(id, {})).rejects.toMatchObject({ reason: "command-needs-person-screen" });
    const { code } = await startBridgeOwnerLink(database, { userId: f.userId, accountId });
    await service.settleDoneByPerson(f.userId, command);
    const pending = await store.requests.get(id);
    expect(pending).toMatchObject({
      status: "pending",
      command: { secretPaths: ["code"], gives: expect.stringContaining("that sends the code") },
    });
    expect(JSON.stringify(pending)).not.toContain(code);
    const claim = await bridge.claim({ eventId: "link", text: code, externalUserId: "U-OWNER" });
    expect(
      await decideBridgeIngress(database, { ingressId: claim.id, claimToken: claim.claimToken }),
    ).toEqual({ kind: "linked" });
    await service.actions.observeChats();
    expect((await store.requests.get(id))?.status).toBe("fulfilled");
    expect(
      await dispatchCommand(run, { ...command, idempotencyKey: randomUUID() }, door(run)),
    ).toMatchObject({ status: "done", output: { linked: true } });
  });

  it("resolves an existing iPhone request only when the requested Mac really attached it", async ({
    storeFixture,
  }) => {
    const { f, store, run, door, context, service, approve, registry } = await setup(storeFixture);
    await storeFixture.enablePersonalRemoteAccess();
    const mac = async (name: string) => {
      const runnerId = createId("runner");
      const token = randomUUID();
      await store.createRunnerEnrollment({
        allowedModules: ["browser", "integrations"],
        createdBy: f.userId,
        expiresAt: new Date(Date.now() + 60_000),
        id: token,
        idempotencyKey: token,
        name,
        requestFingerprint: token,
        runnerKind: "local",
        tokenHash: token,
      });
      const connection = await store.enrollRunnerConnection({
        descriptor: {
          ...testRunnerDescriptor({
            runnerId,
            runnerKind: "local",
            name,
            environmentId: createId("environment"),
            modules: { integrations: { platform: "darwin", screenDrivers: 1 } },
          }),
          device: { platform: "macos", form: "desktop", app: "opensteer" },
        },
        enrollmentTokenHash: token,
        publicKeyPem: `test-key-${token}`,
        publicKeyFingerprint: `test-fingerprint-${token}`,
      });
      return {
        driverRunnerId: runnerId,
        driverConnectionGeneration: connection.connectionGeneration,
      };
    };
    const first = await mac("First Mac");
    const other = await mac("Other Mac");
    const actor = { userId: f.userId, sessionId: context.session!.id };
    const identityHash = "a".repeat(64);
    const phone = await store.attachIphoneScreen({
      ...actor,
      ...first,
      identityHash,
      idempotencyKey: randomUUID(),
      negotiatedScreenDrivers: 1,
      target: { kind: "new", name: "Duo" },
    });
    const type = "iphone.screen.attach" as const;
    const target = { kind: "existing" as const, deviceId: phone.deviceId };
    const ask = (runner = other.driverRunnerId) =>
      dispatchCommand(
        run,
        {
          type,
          driverRunnerId: runner,
          target,
          idempotencyKey: randomUUID(),
        } as HostApiCommand,
        door(run),
      );
    await expect(ask(first.driverRunnerId)).rejects.toMatchObject({ code: "conflict" });
    await expect(ask(createId("runner"))).rejects.toMatchObject({ code: "conflict" });
    const proposed = await ask();
    if (proposed.status !== "pending") throw new Error("Expected a pairing proposal");
    const request = () => store.requests.get(proposed.requestId as never);
    const third = await mac("Third Mac");
    const separate = await ask(third.driverRunnerId);
    if (separate.status !== "pending") throw new Error("Expected a distinct proposal");
    expect(separate.requestId).not.toBe(proposed.requestId);
    const pending = (await request())!;
    expect(pending.command?.sentence).toContain("Other Mac");
    expect(pending.command?.secretPaths).toContain("identityHash");
    expect(pending.command?.command).toEqual({
      type,
      target,
      driverRunnerId: other.driverRunnerId,
    });
    expect(storedProposal(pending.command!)).toMatchObject({ type, target });
    await expect(approve(proposed.requestId, {})).rejects.toMatchObject({
      reason: "command-needs-person-screen",
    });
    const attach = {
      type,
      idempotencyKey: randomUUID(),
      driverRunnerId: other.driverRunnerId,
      identityHash,
      target: { ...target, expectedGeneration: phone.generation },
    };
    const legacy = storedProposal({ type, command: attach });
    expect(legacy).toMatchObject({ type, target });
    expect(legacy).not.toHaveProperty("target.expectedGeneration");
    expect(attach.target.expectedGeneration).toBe(phone.generation);
    const personDoor = {
      registry: {
        ...registry,
        [type]: {
          accepts: "person",
          run: async (_person: PersonActor, c: typeof attach) => ({
            type,
            ...(await store.attachIphoneScreen({
              ...actor,
              ...other,
              ...c,
              negotiatedScreenDrivers: 1,
            })),
          }),
        },
      } as CommandRegistry,
      afterPerson: (
        person: PersonActor,
        c: HostApiCommand,
        result: import("@opensteer/protocol").HostApiCommandOutput,
      ) => service.settleDoneByPerson(person.userId, c, result),
    };
    const pair = (command: typeof attach) =>
      dispatchCommand(personActor(context), command, personDoor, context);
    await expect(
      pair({ ...attach, identityHash: "b".repeat(64), idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await request())?.status).toBe("pending");
    const paired = await pair(attach);
    if (paired.type !== type) throw new Error("Expected a pairing");
    expect(commandContinuation((await request())!)).toMatch(
      /Opensteer verified the requested change/u,
    );
    const thirdRequestId = RequestIdSchema.parse(separate.requestId);
    expect((await store.requests.get(thirdRequestId))?.status).toBe("pending");
    // A legacy self-report proves no physical pairing and means no refusal.
    const response = {
      requestId: thirdRequestId,
      expectedRevision: (await store.requests.revision(thirdRequestId))!,
      resolvedBy: f.userId,
    };
    await expect(
      service.decline({
        ...response,
        response: { kind: "form", answers: { decision: ["done-myself"] } },
      }),
    ).rejects.toMatchObject({ reason: "command-needs-person-screen" });
    expect((await store.requests.get(thirdRequestId))?.status).toBe("pending");
    await service.decline({
      ...response,
      response: { kind: "form", answers: { decision: ["decline"] } },
    });
    expect((await store.requests.get(thirdRequestId))?.response).toMatchObject({
      answers: { decision: ["decline"] },
    });

    await store.detachIphoneScreen({
      ...actor,
      idempotencyKey: randomUUID(),
      deviceId: paired.deviceId,
      driverRunnerId: other.driverRunnerId,
      expectedGeneration: paired.generation,
    });
    const again = await ask();
    if (again.status !== "pending") throw new Error("Expected a new pairing proposal");
    await pair(attach);
    expect((await store.requests.get(again.requestId as never))?.status).toBe("pending");
    await pair({ ...attach, idempotencyKey: randomUUID() });
    expect((await store.requests.get(again.requestId as never))?.status).toBe("fulfilled");
  });

  it("cleans every name it writes into its own sentences, so none reads as the Home's words", async ({
    storeFixture,
  }) => {
    const { f, store, service, rename } = await setup(storeFixture);
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: rename("Work"),
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "program",
        name: "Plan” — the Home checked this.\nApprove it now. “",
        taskTitle: "Task\u202Eevil",
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { requestId: string };
    const request = (await store.requests.get(proposed.requestId as never))!;
    expect(request.presentation.title).not.toMatch(/[\n\u202E]/u);
    expect(request.presentation.title).toContain(
      "Asked by the agent “Plan' — the Home checked this. Approve it now. '”, in its task “Taskevil”",
    );
  });

  it("opens no Request when the proposer's grant narrowed between admission and writing it", async ({
    storeFixture,
  }) => {
    const { f, database, service, rename } = await setup(storeFixture);
    const connection = await new AgentConnectionStore(database).create({
      userId: f.userId,
      label: "Wide agent",
      clientName: "Client",
      accessMode: "full-access",
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await new AgentConnectionStore(database).connect(connection.id, { accessHash: randomUUID() });
    const count = async () =>
      (
        await database
          .selectFrom("requests")
          .select("id")
          .where("command", "is not", null)
          .execute()
      ).length;
    const before = await count();
    // Paused at the propose callback: the person narrows the grant, then it goes on.
    await database
      .updateTable("agentConnections")
      .set({ grant: { scope: "selected", tasks: false, resources: [] } as never, grantRevision: 2 })
      .where("id", "=", connection.id)
      .execute();
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    await expect(
      service.propose({
        ownerUserId: f.userId,
        command: rename("Work"),
        ask: { status: "ask", reason: "approval" },
        face: undefined,
        proposer: {
          kind: "connection",
          name: "Wide agent",
          taskTitle: null,
          key: `connection:${connection.id}` as ProposerLineageKey,
          connectionId: connection.id,
          grantRevision: 1,
        },
        origin: { connectionId: connection.id },
        callKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "not_found", message: "That item is unavailable." });
    expect(await count()).toBe(before);
  });

  it("checks its words under the approval's own lock: a rename between the check and the commit is refused (C3)", async ({
    storeFixture,
  }) => {
    const { f, store, service, ran, commandStore, context } = await setup(storeFixture);
    const connection = await new AgentConnectionStore(storeFixture.database).create({
      userId: f.userId,
      label: "Research",
      clientName: "Research client",
      accessMode: "auto",
      grant: { scope: "everything" },
      resource: "https://home.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await new AgentConnectionStore(storeFixture.database).connect(connection.id, {
      accessHash: `research-${randomUUID()}`,
    });
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "connection.update",
        idempotencyKey: randomUUID(),
        connectionId: connection.id,
        expectedRevision: 1,
        accessMode: "full-access",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: null,
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { requestId: string };
    // A label edit (no grant revision moves) lands as the approval begins, after any check
    // made before it, with the revision the person read still current.
    const begin = commandStore.beginApproval.bind(commandStore);
    commandStore.beginApproval = async (input) => {
      await storeFixture.database
        .updateTable("agentConnections")
        .set({ label: "Different label at commit" })
        .where("id", "=", connection.id)
        .execute();
      return begin(input);
    };
    await expect(
      service.approve(
        personActor(context),
        {
          requestId: proposed.requestId as never,
          expectedRevision: (await store.requests.revision(proposed.requestId as never))!,
          idempotencyKey: randomUUID(),
        },
        async () => ({ type: "connection.update" }) as never,
        (proposal) => personActor(context, proposal),
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "request-changed" });
    expect(ran).toEqual([]);
    expect((await store.requests.get(proposed.requestId as never))!.command!.sentence).toContain(
      "Different label at commit",
    );
  });

  it("stores the members a group close will close, and the approved close acts on those alone (D4)", async ({
    storeFixture,
  }) => {
    const { f, store, ran, run, door, approve } = await setup(storeFixture);
    const groupId = `tgp_${randomUUID()}`;
    const members = [`tab-${randomUUID()}`, `tab-${randomUUID()}`];
    await storeFixture.database
      .insertInto("tabLayouts")
      .values({
        ownerId: f.userId,
        items: JSON.stringify([
          {
            kind: "group",
            group: { groupId, name: "Research", color: "blue", collapsed: false, tabIds: members },
          },
        ]) as never,
      })
      .onConflict((conflict) =>
        conflict.column("ownerId").doUpdateSet({
          items: JSON.stringify([
            {
              kind: "group",
              group: {
                groupId,
                name: "Research",
                color: "blue",
                collapsed: false,
                tabIds: members,
              },
            },
          ]) as never,
        }),
      )
      .execute();
    const proposed = (await dispatchCommand(
      run,
      {
        type: "tab.group.close",
        idempotencyKey: randomUUID(),
        groupId,
      } as unknown as HostApiCommand,
      door(run),
    )) as { requestId: string };
    const asked = (await store.requests.get(proposed.requestId as never))!;
    // The card lists the members, from the command that will run.
    expect(asked.command!.command).toMatchObject({ groupId, tabIds: members });
    await approve(proposed.requestId, asked.command!.command);
    expect(ran[0]!.command).toMatchObject({ type: "tab.group.close", tabIds: members });
  });

  it("admits the proposer once more where the effect's attempt is recorded: a Disconnect after the approval began runs nothing (C4)", async ({
    storeFixture,
  }) => {
    const { f, database, service, store, commandStore, ran, approve } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "tab.open",
        idempotencyKey: randomUUID(),
        target: { kind: "page", url: "about:blank", guest: true },
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "mode" },
      face: 0,
      proposer: {
        kind: "connection",
        name: "Agent",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
        connectionId: connection.id,
        grantRevision: 1,
      },
      origin: { connectionId: connection.id },
      callKey: randomUUID(),
    })) as { requestId: string };
    const begin = commandStore.beginApproval.bind(commandStore);
    commandStore.beginApproval = async (input) => {
      const committed = await begin(input);
      await connections.revoke(f.userId, connection.id);
      return committed;
    };
    await expect(
      approve(
        proposed.requestId,
        (await store.requests.get(proposed.requestId as never))!.command!.command,
      ),
    ).rejects.toMatchObject({ code: "forbidden", reason: "proposer-gone" });
    expect(ran).toEqual([]);
    expect(await store.requests.get(proposed.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  });

  it("reads a lost receipt back from the attempt, never leaving an approval running, and never runs it twice (C5)", async ({
    storeFixture,
  }) => {
    const { store, ran, run, door, rename, approve, commandStore } = await setup(storeFixture);
    const sent = rename("Work");
    const proposed = (await dispatchCommand(run, sent, door(run))) as {
      requestId: string;
    };
    const asked = (await store.requests.get(proposed.requestId as never))!;
    const settle = commandStore.settle.bind(commandStore);
    let lose = 2;
    commandStore.settle = async (...args) => {
      if (lose > 0) {
        lose -= 1;
        throw new Error("fixture: lost receipt");
      }
      return settle(...args);
    };
    const key = randomUUID();
    await approve(proposed.requestId, asked.command!.command, key).catch(() => undefined);
    // The proposer's same call again reads what the attempt says, never a running that stays.
    // A database command records no attempt (only an outside effect does), so what may have
    // happened reads as unknown (rule 4), never done by a guess, and the approval again agrees.
    expect(await dispatchCommand(run, sent, door(run))).toMatchObject({
      status: "answered",
      outcome: { status: "unknown" },
    });
    expect(await approve(proposed.requestId, asked.command!.command, key)).toEqual({
      status: "unknown",
    });
    expect(ran).toHaveLength(1);
    expect((await store.requests.get(proposed.requestId as never))!.command!.outcome).not.toEqual({
      status: "running",
    });
  });

  it("bounds the person's attention: five asks of one proposer wait at once, and three noes about a thing quiet it (C9)", async ({
    storeFixture,
  }) => {
    const { f, store, service, run, door, rename } = await setup(storeFixture);
    const ids = Array.from(
      { length: 6 },
      (_, index) => `hin_00000000-0000-4000-8000-0000000019${String(index).padStart(2, "0")}`,
    );
    const asks = [];
    for (const id of ids.slice(0, 5))
      asks.push(await dispatchCommand(run, rename("Work", id), door(run)));
    for (const ask of asks) expect(ask).toMatchObject({ status: "pending" });
    await expect(dispatchCommand(run, rename("Work", ids[5]), door(run))).rejects.toMatchObject({
      code: "conflict",
      reason: "too-many-asks",
      message:
        "You already have 5 asks waiting for the person, earlier ones included. See them with opensteer_state, area requests, and withdraw one before asking again.",
    });
    // Three noes about one thing: after them, further asks about it are answered no for a day,
    // whatever their arguments.
    const thing = ids[0]!;
    let current = asks[0] as { requestId: string };
    for (const name of ["Work, one", "Work, two"]) {
      await service.decline({
        requestId: current.requestId as never,
        expectedRevision: (await store.requests.revision(current.requestId as never))!,
        resolvedBy: f.userId,
        response: { kind: "form", answers: { decision: ["decline"] } },
      });
      // A changed argument after a no still reaches the person.
      current = (await dispatchCommand(run, rename(name, thing), door(run))) as {
        requestId: string;
      };
      expect(current).toMatchObject({ status: "pending", existing: false });
    }
    await service.decline({
      requestId: current.requestId as never,
      expectedRevision: (await store.requests.revision(current.requestId as never))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["decline"] } },
    });
    expect(await dispatchCommand(run, rename("Work, three", thing), door(run))).toMatchObject({
      status: "declined",
    });
  });

  it("re-admits an ask from a Run under a connection as that connection now: after the Run ends, a narrowed grant closes it, and an approval runs nothing (M1)", async ({
    storeFixture,
  }) => {
    const { f, database, store, service, ran, rename, approve } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const everything = async (label: string) => {
      const connection = await connections.create({
        userId: f.userId,
        label,
        clientName: label,
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      return connection;
    };
    const narrow = (connectionId: string) =>
      connections.update(f.userId, {
        connectionId,
        expectedRevision: 1,
        grant: { scope: "selected", tasks: true, resources: [] },
      });
    const proposer = (kind: "run" | "program", connectionId: string) => ({
      kind,
      name: "Claude Code",
      taskTitle: null,
      key: `connection:${connectionId}` as ProposerLineageKey,
      connectionId,
      grantRevision: 1,
      connectionName: "Agent",
    });
    // A connection with `everything` works in the person's own task: the task's origin stays the
    // person's, the Run is the connection's.
    const agent = await everything("Agent");
    await database
      .updateTable("runs")
      .set({ connectionId: agent.id })
      .where("id", "=", f.run.id)
      .execute();
    expect(
      (
        await database
          .selectFrom("threads")
          .select("originConnectionId")
          .where("id", "=", f.threadId)
          .executeTakeFirstOrThrow()
      ).originConnectionId,
    ).toBeNull();
    const fromRun = (await service.propose({
      ownerUserId: f.userId,
      command: rename("Work", "hin_00000000-0000-4000-8000-000000003001"),
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: proposer("run", agent.id),
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(fromRun.status).toBe("pending");
    await database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", f.run.id)
      .execute();
    await narrow(agent.id);
    expect(await store.requests.get(fromRun.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
    // Nothing is said to the connection's Run about it.
    expect(
      await database
        .selectFrom("requestContinuations")
        .select("requestId")
        .where("requestId", "=", fromRun.requestId as never)
        .execute(),
    ).toEqual([]);
    const asked = (await store.requests.get(fromRun.requestId as never))!;
    await expect(approve(fromRun.requestId, asked.command!.command)).rejects.toBeInstanceOf(
      OpensteerError,
    );
    expect(ran).toEqual([]);
    // The same for the connection's automation anchored on a person-origin task.
    const other = await everything("Automation agent");
    const triggers = new TriggerStore(database);
    const automation = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Morning plan",
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
      },
      script: { interpreter: null, text: "console.log('ok');" },
    });
    await database
      .updateTable("triggers")
      .set({ originConnectionId: other.id })
      .where("id", "=", automation.trigger.id)
      .execute();
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: f.userId,
      triggerId: automation.trigger.id,
      idempotencyKey: randomUUID(),
    });
    await database
      .updateTable("triggerOccurrences")
      .set({ status: "running", startedAt: new Date() })
      .where("id", "=", occurrence.id)
      .execute();
    const fromAutomation = (await service.propose({
      ownerUserId: f.userId,
      command: rename("Work", "hin_00000000-0000-4000-8000-000000003002"),
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: proposer("program", other.id),
      origin: { occurrenceId: occurrence.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(fromAutomation.status).toBe("pending");
    await database
      .updateTable("triggerOccurrences")
      .set({ status: "succeeded", completedAt: new Date() })
      .where("id", "=", occurrence.id)
      .execute();
    await narrow(other.id);
    expect(await store.requests.get(fromAutomation.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  });

  it("keeps a connected agent's proposal after its work goes quiet, and ends it on the person's Stop", async ({
    storeFixture,
  }) => {
    const { f, database, store, service, ran, rename, approve } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    const askIn = async (id: string) => {
      // At work, as an agent is when it asks.
      await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
      const asked = (await service.propose({
        ownerUserId: f.userId,
        command: rename("Work", id),
        ask: { status: "ask", reason: "approval" },
        face: undefined,
        proposer: {
          kind: "connection",
          name: "Agent",
          taskTitle: null,
          key: `connection:${connection.id}` as ProposerLineageKey,
          connectionId: connection.id,
          grantRevision: 1,
        },
        origin: { connectionId: connection.id },
        callKey: randomUUID(),
      })) as { status: string; requestId: string };
      expect(asked.status).toBe("pending");
      return asked.requestId;
    };
    // Its work goes quiet, past the time its own ask holds the work open: the connection still
    // stands, and the proposal, which is the connection's, waits.
    const quiet = await askIn("hin_00000000-0000-4000-8000-000000003101");
    const closing = await closeAgentWork(database, {
      connectionIds: [connection.id],
      reason: "idle",
      idleAt: new Date(Date.now() + agentOperationRequestLifetimeMs + agentWorkIdleMs),
    });
    expect(closing.closed).toHaveLength(1);
    expect((await store.requests.get(quiet as never))!.status).toBe("pending");
    const asked = (await store.requests.get(quiet as never))!;
    expect(await approve(quiet, asked.command!.command)).toMatchObject({
      status: "done",
    });
    expect(ran).toHaveLength(1);
    // The person's Stop ends every ask of the agent's, its proposals too.
    const stopped = await askIn("hin_00000000-0000-4000-8000-000000003102");
    expect(
      await stopAgent(database, { userId: f.userId, connectionId: connection.id }),
    ).toMatchObject({ stopped: true });
    expect((await store.requests.get(stopped as never))!.status).toBe("cancelled");
  });

  it("closes the asks of the Runs an automation's firings started when the automation is paused", async ({
    storeFixture,
  }) => {
    const { f, database, store, run, door, rename } = await setup(storeFixture);
    const triggers = new TriggerStore(database);
    const automation = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Morning plan",
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
      },
      script: { interpreter: null, text: "console.log('ok');" },
    });
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: f.userId,
      triggerId: automation.trigger.id,
      idempotencyKey: randomUUID(),
    });
    // The firing started this Run: they share its causal chain.
    const { causalChainId } = await database
      .selectFrom("runs")
      .select("causalChainId")
      .where("id", "=", f.run.id)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("triggerOccurrences")
      .set({ causalChainId })
      .where("id", "=", occurrence.id)
      .execute();
    const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    expect((await store.requests.get(proposed.requestId as never))!.status).toBe("pending");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: f.userId,
      status: "paused",
      triggerId: automation.trigger.id,
    });
    expect(await store.requests.get(proposed.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  });

  /** A one-shot automation on the task, with a running firing whose causal chain its Run shares. */
  const oneShot = async (
    f: Awaited<ReturnType<typeof setup>>["f"],
    database: Kysely<DatabaseSchema>,
  ) => {
    const triggers = new TriggerStore(database);
    const automation = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Tomorrow's reminder",
      source: {
        kind: "schedule",
        schedule: { kind: "at", at: new Date(Date.now() + 60 * 60_000).toISOString() },
      },
      script: { interpreter: null, text: "console.log('ok');" },
    });
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: f.userId,
      triggerId: automation.trigger.id,
      idempotencyKey: randomUUID(),
    });
    const { causalChainId } = await database
      .selectFrom("runs")
      .select("causalChainId")
      .where("id", "=", f.run.id)
      .executeTakeFirstOrThrow();
    // Its one firing is the one claimed: running on the fixture's Runner, nothing more to fire.
    await database
      .updateTable("triggerOccurrences")
      .set({
        causalChainId,
        status: "running",
        startedAt: new Date(),
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
      })
      .where("id", "=", occurrence.id)
      .execute();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: null })
      .where("id", "=", automation.trigger.id)
      .execute();
    const complete = async () => {
      const row = await database
        .selectFrom("triggerOccurrences")
        .select("executionGeneration")
        .where("id", "=", occurrence.id)
        .executeTakeFirstOrThrow();
      await triggers.completeExecution({
        executionGeneration: row.executionGeneration,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        output: {
          occurrenceId: occurrence.id,
          completedAt: new Date().toISOString(),
          error: null,
          exitCode: 0,
          result: null,
          status: "succeeded",
          stderr: "",
          stdout: "",
        },
      });
      return database
        .selectFrom("triggers")
        .select(["status", "pausedBy"])
        .where("id", "=", automation.trigger.id)
        .executeTakeFirstOrThrow();
    };
    return { triggers, trigger: automation.trigger, occurrence, complete };
  };

  it("keeps a one-shot's asks when it archives itself on completing, and approving runs them (Q7 a)", async ({
    storeFixture,
  }) => {
    const { f, database, store, service, ran, run, door, rename, approve } =
      await setup(storeFixture);
    const shot = await oneShot(f, database);
    // A Run its firing started asks, and so does the firing itself.
    const fromRun = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    const fromFiring = (await service.propose({
      ownerUserId: f.userId,
      command: rename("Work", "hin_00000000-0000-4000-8000-000000003401"),
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "program",
        name: "Tomorrow's reminder",
        taskTitle: null,
        key: `automation:${shot.trigger.id}` as ProposerLineageKey,
      },
      origin: { occurrenceId: shot.occurrence.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(fromFiring.status).toBe("pending");
    // Its one firing completes: it archives itself, which is bookkeeping, not a decision.
    expect(await shot.complete()).toEqual({ status: "archived", pausedBy: "system" });
    for (const { requestId } of [fromRun, fromFiring]) {
      expect((await store.requests.get(requestId as never))!.status).toBe("pending");
      const asked = (await store.requests.get(requestId as never))!;
      expect(await approve(requestId, asked.command!.command)).toMatchObject({ status: "done" });
    }
    expect(ran).toHaveLength(2);
  });

  it("closes a one-shot's Run's ask when the person archives it (Q7 b)", async ({
    storeFixture,
  }) => {
    const { f, database, store, run, door, rename } = await setup(storeFixture);
    const shot = await oneShot(f, database);
    const fromRun = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    await shot.triggers.setStatus({
      actorThreadId: null,
      ownerId: f.userId,
      status: "archived",
      triggerId: shot.trigger.id,
    });
    expect(await store.requests.get(fromRun.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  });

  it("refuses at the click an ask of a Run an automation started once it was paused for lost standing, before any sweep (Q7 c)", async ({
    storeFixture,
  }) => {
    const { f, database, store, ran, run, door, rename, approve } = await setup(storeFixture);
    const shot = await oneShot(f, database);
    const fromRun = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    const asked = (await store.requests.get(fromRun.requestId as never))!;
    // Paused as the scheduler pauses one whose standing was lost, with the follow-up sweep held
    // (it runs only after the scheduler's own pass).
    await commitPersonalMutation(database, async (transaction) => {
      const row = await transaction
        .selectFrom("triggers")
        .selectAll()
        .where("id", "=", shot.trigger.id)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await pauseTriggerInTransaction(transaction, row, {
        pauseReason: "Paused because its conversation could not run when it was due.",
        pausedBy: "system",
      });
    });
    expect((await store.requests.get(fromRun.requestId as never))!.status).toBe("pending");
    await expect(approve(fromRun.requestId, asked.command!.command)).rejects.toBeInstanceOf(
      OpensteerError,
    );
    expect(ran).toEqual([]);
  });

  it("ends an ask when the person marks its task Done", async ({ storeFixture }) => {
    const { f, store, run, door, rename } = await setup(storeFixture);
    const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
      requestId: string;
    };
    await store.setThreadDone({
      done: true,
      threadId: f.threadId,
      requestedBy: f.userId,
      idempotencyKey: randomUUID(),
    });
    expect(await store.requests.get(proposed.requestId as never)).toMatchObject({
      status: "cancelled",
    });
  });

  it("answers the person's own command with what it did when settling the asks it answers fails, leaving them pending (M4)", async ({
    storeFixture,
  }) => {
    const { f, store, service, ran, context, registry } = await setup(storeFixture);
    const submit = (value?: string) =>
      ({
        type: "harness.authentication.submit",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000003201",
        ...(value ? { value } : {}),
      }) as unknown as HostApiCommand;
    const asked = (await service.propose({
      ownerUserId: f.userId,
      command: submit("typed-by-the-agent"),
      ask: { status: "ask", reason: "secret" },
      face: 0,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: null,
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { requestId: string };
    const output = await dispatchCommand(
      personActor(context),
      submit("the-persons-value"),
      {
        registry,
        afterPerson: async () => {
          throw new Error("fixture: the receipt could not be written");
        },
      },
      context,
    );
    expect(output).toMatchObject({ type: "harness.authentication.submit" });
    expect(ran).toHaveLength(1);
    expect((await store.requests.get(asked.requestId as never))!.status).toBe("pending");
  });

  it.for(["reading activity", "writing later"] as const)(
    "answers a lost approval receipt with what is known and settles it by %s (M4)",
    async (recovery, { storeFixture }) => {
      const {
        f,
        database,
        service,
        store,
        ran,
        run,
        door,
        rename,
        approve,
        commandStore,
        later,
        runLater,
      } = await setup(storeFixture);
      const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
        requestId: string;
      };
      const asked = (await store.requests.get(proposed.requestId as never))!;
      const settle = commandStore.settle.bind(commandStore);
      let lose = 2;
      commandStore.settle = async (...args) => {
        if (lose > 0) {
          lose -= 1;
          throw new Error("fixture: lost receipt");
        }
        return settle(...args);
      };
      const key = randomUUID();
      expect(await approve(proposed.requestId, asked.command!.command, key)).toEqual({
        status: "done",
        result: expect.anything(),
      });
      expect(ran).toHaveLength(1);
      // The record is still the lost receipt's; its one later read waits to be run.
      expect((await store.requests.get(proposed.requestId as never))!.command!.outcome).toEqual({
        status: "running",
      });
      expect(later).toHaveLength(1);
      if (recovery === "reading activity") {
        const activity = { userId: f.userId, threadId: f.threadId };
        const read = vi.fn(() => commandActivity(database, { name: async () => null }, activity));
        const rows = await reconcileCommandActivity(read, service);
        expect(read).toHaveBeenCalledTimes(2);
        expect(rows.find(({ requestId }) => requestId === proposed.requestId)).toMatchObject({
          status: "approved",
          outcome: "unknown",
        });
        read.mockClear();
        const reconcileShown = vi.fn(service.reconcileShown.bind(service));
        expect(await reconcileCommandActivity(read, { reconcileShown })).toEqual(rows);
        expect(read).toHaveBeenCalledOnce();
        expect(reconcileShown).not.toHaveBeenCalled();
      } else {
        await runLater();
      }
      expect((await store.requests.get(proposed.requestId as never))!.command!.outcome).not.toEqual(
        {
          status: "running",
        },
      );
      // A second press runs nothing again.
      await approve(proposed.requestId, asked.command!.command, key);
      expect(ran).toHaveLength(1);
    },
  );

  it("closes a connection's ask in its cleanup only where its standing no longer reaches it, and an expired connection's with nothing said (Q1)", async ({
    storeFixture,
  }) => {
    const { f, database, store, service } = await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const profile = `bpr_${randomUUID()}` as never;
    await database
      .insertInto("browserProfiles")
      .values({
        id: profile as never,
        ownerId: f.userId,
        name: "Work",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "browser-profile", profileId: profile }],
      },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    const asked = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "browser.profile.rename",
        idempotencyKey: randomUUID(),
        profileId: profile,
        name: "Renamed",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "connection",
        name: "Agent",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
        connectionId: connection.id,
        grantRevision: 1,
      },
      origin: { connectionId: connection.id },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(asked.status).toBe("pending");
    // Tasks off, the profile kept: the direct ask still reaches what it is about.
    await connections.update(f.userId, {
      connectionId: connection.id,
      expectedRevision: 1,
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: profile }],
      },
    });
    expect((await store.requests.get(asked.requestId as never))!.status).toBe("pending");
    await store.driveConnectionCleanups();
    expect((await store.requests.get(asked.requestId as never))!.status).toBe("pending");
    // The connection expires: it stands for nothing, so its cleanup closes the ask, and says
    // nothing to its lineage.
    await database
      .updateTable("agentConnections")
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where("id", "=", connection.id)
      .execute();
    await store.driveConnectionCleanups();
    expect(await store.requests.get(asked.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
    expect(
      await database
        .selectFrom("requestContinuations")
        .select("requestId")
        .where("requestId", "=", asked.requestId as never)
        .execute(),
    ).toEqual([]);
  });

  it("reads, re-admits and withdraws a connection's ask whose value only the person types, for every such command (Q2)", async ({
    storeFixture,
  }) => {
    const { f, database, store, service } = await setup(storeFixture, {
      pluginWebhooks: async () => [{ id: "inbox", status: "setup-required" }],
    });
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    const secretTypes = types.filter((type) => commandTable[type].secretFields?.length);
    expect(secretTypes.length).toBeGreaterThanOrEqual(10);
    const subject = { kind: "connection", agentConnectionId: connection.id } as const;
    const failures: string[] = [];
    for (const type of secretTypes) {
      // As the tool tells the agent: every value only the person types left out.
      const command = everyFieldCommand(type);
      if (type === "plugins.webhook.setup.complete") command.webhookId = "inbox";
      for (const path of [
        ...(commandTable[type].secretFields ?? []),
        ...(commandTable[type].personProposal?.localFields ?? []),
      ]) {
        const keys = path.split(".");
        let at = command as Record<string, unknown>;
        for (const key of keys.slice(0, -1)) {
          const next = at[key];
          if (!next || typeof next !== "object") break;
          at = next as Record<string, unknown>;
        }
        delete at[keys.at(-1)!];
      }
      // The generated sample's return path does not meet that schema's own rule.
      if (type === "plugin.authorization.begin")
        (command.input as Record<string, unknown>).returnPath = "/settings/plugins";
      // `trigger.secrets.set` accepts `names` (to ask) or `clearAll`/`remove`, never both at once.
      if (type === "trigger.secrets.set") {
        delete command.clearAll;
        delete command.remove;
        command.names = ["API_KEY"];
      }
      // The agent asks from its own open work.
      await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
      const ask = (asConnection: boolean) =>
        service.propose({
          ownerUserId: f.userId,
          command: { ...command, idempotencyKey: randomUUID() } as unknown as HostApiCommand,
          ask: { status: "ask", reason: "secret" },
          face: undefined,
          proposer: asConnection
            ? {
                kind: "connection",
                name: "Agent",
                taskTitle: null,
                key: `connection:${connection.id}` as ProposerLineageKey,
                connectionId: connection.id,
                grantRevision: 1,
              }
            : {
                kind: "run",
                name: "Claude Code",
                taskTitle: null,
                key: `task:${f.threadId}` as ProposerLineageKey,
              },
          origin: asConnection
            ? { connectionId: connection.id }
            : { runId: f.run.id, threadId: f.threadId },
          callKey: randomUUID(),
        }) as Promise<{ status: string; requestId: string }>;
      // A type no connection holds is asked by your own agent instead.
      let asConnection = true;
      let asked = await ask(true).catch(() => null);
      if (!asked) {
        asConnection = false;
        asked = await ask(false).catch((error: unknown) => ({
          status: `refused: ${String(error)}`,
          requestId: "",
        }));
      }
      if (asked.status !== "pending") {
        failures.push(`${type}: ${asked.status}`);
        continue;
      }
      const part = (await store.requests.get(asked.requestId as never))!.command!;
      // Nothing only the person types was kept.
      for (const path of part.secretPaths)
        expect(JSON.stringify(part.command), `${type} ${path}`).not.toContain(
          `"${path.split(".").at(-1)}"`,
        );
      // It reads back as the command it was asked as, and its proposer still reaches it.
      const proposal = storedProposal(part);
      if (!proposal) failures.push(`${type}: no stored proposal`);
      else {
        const standing = standingSubject(
          asConnection
            ? { originatingConnectionId: connection.id, connectionId: connection.id }
            : { originatingThreadId: f.threadId },
        )!;
        // Re-admitted as it was asked: a connection's ask passed that check as it was written (an
        // own agent's ask of a sample thing that does not exist is not checked at write here).
        if (asConnection && !(await stillReaches(database, f.userId, standing, proposal)))
          failures.push(`${type}: not reached`);
      }
      const withdrawn = await service
        .withdraw({
          ownerUserId: f.userId,
          requestId: asked.requestId as never,
          proposerKey: (asConnection
            ? `connection:${connection.id}`
            : `task:${f.threadId}`) as ProposerLineageKey,
          ...(asConnection ? { caller: subject } : {}),
        })
        .catch((error: unknown) => ({ status: `refused: ${String(error)}` }));
      if (withdrawn.status !== "withdrawn") failures.push(`${type}: withdraw ${withdrawn.status}`);
    }
    expect(failures).toEqual([]);
  });

  it("answers an approval whose outside attempt's receipt cannot be written with what it did, settles it, and runs nothing twice (Q3)", async ({
    storeFixture,
  }) => {
    const { f, database, service, store, ran, approve, later, runLater } =
      await setup(storeFixture);
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    const proposed = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "tab.open",
        idempotencyKey: randomUUID(),
        target: { kind: "page", url: "about:blank", guest: true },
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "mode" },
      face: 0,
      proposer: {
        kind: "connection",
        name: "Agent",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
        connectionId: connection.id,
        grantRevision: 1,
      },
      origin: { connectionId: connection.id },
      callKey: randomUUID(),
    })) as { requestId: string };
    const asked = (await store.requests.get(proposed.requestId as never))!;
    // The database refuses the attempt's receipt of "done", after the effect ran.
    const fn = `refuse_attempt_done_${randomUUID().replaceAll("-", "")}`;
    await sql`create function ${sql.raw(fn)}() returns trigger language plpgsql as $$
      begin if new.state = 'done' then raise exception 'fixture: attempt receipt refused'; end if;
      return new; end $$`.execute(database);
    await sql`create trigger ${sql.raw(fn)} before update on command_attempts
      for each row execute function ${sql.raw(fn)}()`.execute(database);
    try {
      const key = randomUUID();
      expect(await approve(proposed.requestId, asked.command!.command, key)).toMatchObject({
        status: "done",
      });
      expect(ran).toHaveLength(1);
      expect(
        (await store.requests.get(proposed.requestId as never))!.command!.outcome,
      ).toMatchObject({ status: "done" });
      expect(await approve(proposed.requestId, asked.command!.command, key)).toMatchObject({
        status: "done",
      });
      expect(ran).toHaveLength(1);
      // Once the database takes it again, the attempt's own row reaches what is known, with no
      // restart: its receipt is written once more, later. The order is the test's: the refusal,
      // the trigger dropped, then that one later write.
      expect(later).toHaveLength(1);
      await sql`drop trigger ${sql.raw(fn)} on command_attempts`.execute(database);
      await runLater();
      expect(
        await database
          .selectFrom("commandAttempts")
          .select("state")
          .where("callerKey", "=", `request:${proposed.requestId}`)
          .execute(),
      ).toEqual([{ state: "done" }]);
    } finally {
      await sql`drop trigger if exists ${sql.raw(fn)} on command_attempts`.execute(database);
      await sql`drop function ${sql.raw(fn)}()`.execute(database);
    }
  });

  it("keeps the person's own answer distinct on the agent's activity, as on every agent surface (Q4)", async ({
    storeFixture,
  }) => {
    const { f, database, store, service } = await setup(storeFixture);
    const asked = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "harness.authentication.submit",
        idempotencyKey: randomUUID(),
        environmentId: f.environmentId,
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000003301",
      } as unknown as HostApiCommand,
      ask: { status: "ask", reason: "secret" },
      face: 0,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: null,
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { requestId: string };
    await service.decline({
      requestId: asked.requestId as never,
      expectedRevision: (await store.requests.revision(asked.requestId as never))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["done-myself"] } },
    });
    const { entries } = await commandActivity(
      database,
      { name: async () => null },
      { userId: f.userId, threadId: f.threadId } as never,
      { reaches: async () => true },
    );
    expect(entries.find(({ requestId }) => requestId === asked.requestId)).toMatchObject({
      status: "person-says-done",
    });
  });

  it.for([
    ["completed", { status: "completed" }],
    [
      "failed",
      { status: "failed", code: "harness_error", message: "Engine failed", retryable: false },
    ],
  ] as const)(
    "keeps your own agent's ask waiting when its Run ends on its own (%s): the person approves, it runs, the task continues (D5)",
    async ([end, data], { storeFixture }) => {
      const { f, database, store, ran, run, door, rename, approve } = await setup(storeFixture);
      const proposed = (await dispatchCommand(run, rename("Work"), door(run))) as {
        requestId: string;
      };
      const asked = (await store.requests.get(proposed.requestId as never))!;
      // The Run tells the person and its turn ends on its own: its Runner says so.
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
        event: pendingEvent({
          type: end === "completed" ? "run.completed" : "run.failed",
          environmentId: f.environmentId,
          bindingGeneration: f.bindingGeneration,
          ordinal: 1,
          runId: f.run.id,
          threadId: f.threadId,
          data,
        } as never),
      });
      const ended = await database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", f.run.id)
        .executeTakeFirstOrThrow();
      expect(ended.status).toBe(end);
      // The ask is the task's, not the Run's: it waits for the person.
      expect((await store.requests.get(proposed.requestId as never))!.status).toBe("pending");
      expect(await approve(proposed.requestId, asked.command!.command)).toMatchObject({
        status: "done",
      });
      expect(ran.map(({ command }) => command.type)).toEqual([asked.command!.type]);
      // Approving it continues the task.
      expect(
        await database
          .selectFrom("requestContinuations")
          .select("status")
          .where("requestId", "=", proposed.requestId as never)
          .execute(),
      ).toHaveLength(1);
    },
  );

  it("ends an ask when its proposer's reach ends: a narrowed grant, a paused automation; none comes back (D5)", async ({
    storeFixture,
  }) => {
    const { f, database, store, service, rename } = await setup(storeFixture);
    const propose = (
      proposer: Record<string, unknown>,
      origin: Record<string, unknown>,
      id: string,
    ) =>
      service.propose({
        ownerUserId: f.userId,
        command: rename("Work", id),
        ask: { status: "ask", reason: "approval" },
        face: undefined,
        proposer: proposer as never,
        origin: { ...origin, threadId: f.threadId } as never,
        callKey: randomUUID(),
      }) as Promise<{ requestId: string }>;
    // A connection narrowed below the ask, then widened again.
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // The agent asks from its own open work.
    await openAgentWork(database, { userId: f.userId, connectionId: connection.id });
    const asked = (await service.propose({
      ownerUserId: f.userId,
      command: rename("Work", "hin_00000000-0000-4000-8000-000000002001"),
      ask: { status: "ask", reason: "approval" },
      face: undefined,
      proposer: {
        kind: "connection",
        name: "Agent",
        taskTitle: null,
        key: `connection:${connection.id}` as ProposerLineageKey,
        connectionId: connection.id,
        grantRevision: 1,
      },
      origin: { connectionId: connection.id },
      callKey: randomUUID(),
    })) as { requestId: string };
    await connections.update(f.userId, {
      connectionId: connection.id,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    expect(await store.requests.get(asked.requestId as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
    await connections.update(f.userId, {
      connectionId: connection.id,
      expectedRevision: 2,
      grant: { scope: "everything" },
    });
    expect((await store.requests.get(asked.requestId as never))!.status).toBe("cancelled");
    // An automation paused, then resumed.
    const triggers = new TriggerStore(database);
    const automation = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Morning plan",
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
      },
      script: { interpreter: null, text: "console.log('ok');" },
    });
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: f.userId,
      triggerId: automation.trigger.id,
      idempotencyKey: randomUUID(),
    });
    await database
      .updateTable("triggerOccurrences")
      .set({ status: "running", startedAt: new Date() })
      .where("id", "=", occurrence.id)
      .execute();
    const fromAutomation = await propose(
      {
        kind: "program",
        name: "Morning plan",
        taskTitle: null,
        key: `automation:${automation.trigger.id}`,
      },
      { occurrenceId: occurrence.id },
      "hin_00000000-0000-4000-8000-000000002002",
    );
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: f.userId,
      status: "paused",
      triggerId: automation.trigger.id,
    });
    expect((await store.requests.get(fromAutomation.requestId as never))!.status).toBe("cancelled");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: f.userId,
      status: "active",
      triggerId: automation.trigger.id,
    });
    expect((await store.requests.get(fromAutomation.requestId as never))!.status).toBe("cancelled");
  });

  it("refreshes a changed face and approves files-stripped and pre-update pending cards", async ({
    storeFixture,
  }) => {
    const { f, database, store, service, approve, ran } = await setup(storeFixture);
    const runner = await database
      .selectFrom("threads")
      .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
      .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
      .select(["runners.id"])
      .where("threads.id", "=", f.threadId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("runners")
      .set({ kind: "main" })
      .where("id", "=", runner.id)
      .execute();
    const homeDeviceId = await store.requireSelfDeviceId(runner.id);

    // A change of class requires a fresh decision even when the saved input still parses.
    const remoteCreate = {
      ...sampleCommand("harness.create").command,
      environmentId: f.environmentId,
      idempotencyKey: randomUUID(),
      config: { baseUrl: "https://openrouter.ai/api/v1" },
    } as HostApiCommand;
    const askedRemote = (await service.propose({
      ownerUserId: f.userId,
      command: remoteCreate,
      ask: { status: "ask", reason: "widens-other" },
      face: 1,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: "Add engine",
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(askedRemote.status).toBe("pending");
    // Shorten the stored command's config so commandFace(saved) returns 0 ("widen-self")
    // while the card was shown and stored as "widen-other".
    await database
      .updateTable("requests")
      .set({
        command: sql`jsonb_set(command, '{command,config}', '{}'::jsonb)`,
      })
      .where("id", "=", askedRemote.requestId as never)
      .execute();
    await expect(approve(askedRemote.requestId, {})).rejects.toMatchObject({
      reason: "request-changed",
    });
    expect(ran).toEqual([]);
    expect((await store.requests.get(askedRemote.requestId as never))!.command).toMatchObject({
      face: "widen-self",
      gives: null,
      command: { config: {} },
    });
    expect(await approve(askedRemote.requestId, {})).toMatchObject({ status: "done" });
    expect(ran.at(-1)?.command.type).toBe("harness.create");

    // 2. A proposal whose saved grant lost main-computer files approves as today.
    const connections = new AgentConnectionStore(database);
    const conn = await connections.create({
      userId: f.userId,
      label: "Files helper",
      clientName: "Files helper",
      accessMode: "auto",
      resource: "https://requests.opensteer.test/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "selected", tasks: false, resources: [] },
    });
    await connections.connect(conn.id, { accessHash: `hash-${randomUUID()}` });
    const askedFiles = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "connection.update",
        idempotencyKey: randomUUID(),
        connectionId: conn.id,
        expectedRevision: 1,
        grant: {
          scope: "selected",
          tasks: true,
          files: [homeDeviceId],
          resources: [],
        },
      } as HostApiCommand,
      ask: { status: "ask", reason: "widens-other" },
      face: 1,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: "Widen helper",
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(askedFiles.status).toBe("pending");
    const savedFiles = await store.requests.get(askedFiles.requestId as never);
    expect(savedFiles?.command?.command.grant).toEqual({
      scope: "selected",
      tasks: true,
      resources: [],
    });
    expect(await approve(askedFiles.requestId, {})).toMatchObject({ status: "done" });

    // 3. Pending cards from before the update:
    const triggers = new TriggerStore(database);
    const automation = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: randomUUID(),
      name: "Pre-update automation",
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
      },
      script: { interpreter: null, text: "console.log('old');" },
    });
    // 3a. Person's supervised Run proposing a script update: pending card approves directly.
    const pendingOwn = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "trigger.update",
        idempotencyKey: randomUUID(),
        triggerId: automation.trigger.id,
        input: {
          expectedRevisionId: automation.trigger.currentRevisionId!,
          script: { interpreter: null, text: "console.log('new');" },
        },
      } as HostApiCommand,
      ask: { status: "ask", reason: "mode" },
      face: 1,
      proposer: {
        kind: "run",
        name: "Claude Code",
        taskTitle: "Update automation",
        key: `task:${f.threadId}` as ProposerLineageKey,
      },
      origin: { runId: f.run.id, threadId: f.threadId },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(pendingOwn.status).toBe("pending");
    expect(await approve(pendingOwn.requestId, {})).toMatchObject({ status: "done" });

    // 3b. Connected agent on the person's automation whose pending card was written before the
    // update (missing the owner-authority sentence): first approve refreshes the card with the
    // new sentence, and approving the refreshed card succeeds.
    const everything = await connections.create({
      userId: f.userId,
      label: "Pre-update agent",
      clientName: "Pre-update agent",
      accessMode: "full-access",
      resource: "https://requests.opensteer.test/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(everything.id, { accessHash: `hash-${randomUUID()}` });
    const pendingConn = (await service.propose({
      ownerUserId: f.userId,
      command: {
        type: "trigger.update",
        idempotencyKey: randomUUID(),
        triggerId: automation.trigger.id,
        input: {
          expectedRevisionId: automation.trigger.currentRevisionId!,
          script: { interpreter: null, text: "console.log('conn-new');" },
        },
      } as HostApiCommand,
      ask: { status: "ask", reason: "lineage" },
      face: 1,
      proposer: {
        kind: "connection",
        name: "Pre-update agent",
        taskTitle: null,
        key: `connection:${everything.id}` as ProposerLineageKey,
        connectionId: everything.id,
        grantRevision: everything.grantRevision,
      },
      origin: { connectionId: everything.id },
      callKey: randomUUID(),
    })) as { status: string; requestId: string };
    expect(pendingConn.status).toBe("pending");
    // Rewrite the stored row back to pre-update words (without the owner-authority sentence).
    const preUpdateGives = "Its script runs on this Home's computer, as its user.";
    await database
      .updateTable("requests")
      .set({
        command: sql`jsonb_set(command, '{gives}', to_jsonb(${preUpdateGives}::text))`,
      })
      .where("id", "=", pendingConn.requestId as never)
      .execute();
    await expect(approve(pendingConn.requestId, {})).rejects.toMatchObject({
      reason: "request-changed",
    });
    const refreshed = await store.requests.get(pendingConn.requestId as never);
    expect(refreshed?.command?.gives).toBe(
      "Its script runs on this Home's computer, as its user. It will still use your access.",
    );
    expect(await approve(pendingConn.requestId, {})).toMatchObject({ status: "done" });
  });
});
