import {
  BrowserProfileIdSchema,
  createId,
  requestTitleMaxLength,
  type AgentConnectionId,
  type AgentGrant,
  type AgentOperationTarget,
  type DeviceId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  findSignInQuestion,
  liveAgentConnection,
  openAgentWork,
  signInQuestionTool,
} from "@opensteer/database";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import { delay } from "@opensteer/shared/delay";
import {
  allBrowsersAccessWarning,
  browserProfileAccessWarning,
  computerBrowsersAccessWarning,
  machineAccessPolicyDefault,
  selectedBrowsersAccessWarning,
} from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentWorkService, operationArgumentDigest } from "./agent-work-service.js";
import { signInQuestion } from "./sign-in-question.js";

async function people({ database, store, ...f }: StoreFixture, key: string) {
  const { userId, runnerId } = await f.startRunFixture(key);
  const deviceId = await store.requireSelfDeviceId(runnerId);
  const profile = async (name: string, archivedAt: Date | null = null) => {
    const id = BrowserProfileIdSchema.parse(createId("browserProfile"));
    await database
      .insertInto("browserProfiles")
      .values({ archivedAt, id, name, ownerId: userId, homeRunnerId: runnerId, purpose: "person" })
      .execute();
    return { kind: "browser-profile" as const, profileId: id };
  };
  const connections = new AgentConnectionStore(database);
  const connect = async (grant: AgentGrant) => {
    const { id } = await connections.create({
      userId,
      label: "Claude",
      clientName: "Claude",
      accessMode: "full-access",
      resource: "http://127.0.0.1/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant,
    });
    await connections.connect(id, { accessHash: id });
    return id;
  };
  const row = (id: string) =>
    database
      .selectFrom("agentConnections")
      .select(["consentVersion", "grantRevision"])
      .where("id", "=", id as never)
      .executeTakeFirstOrThrow();
  const agree = (id: string) =>
    database
      .updateTable("agentConnections")
      .set({ consentVersion: 3 })
      .where("id", "=", id as never)
      .execute();
  return {
    database,
    store,
    userId,
    deviceId,
    connections,
    connect,
    row,
    agree,
    profile,
    work: await profile("Work"),
    personal: await profile("Personal"),
  };
}
type Profile = Awaited<ReturnType<typeof people>>["work"];
const selected = (...resources: Profile[]): AgentGrant => ({
  scope: "selected",
  tasks: false,
  resources,
});
const wholeDevice = (deviceId: DeviceId): AgentGrant => ({
  scope: "selected",
  tasks: false,
  resources: [{ kind: "device", deviceId }],
});

/** The agent's raw connections to one browser, in as many browser sessions as asked. */
async function working(
  agentWork: AgentWorkService,
  f: Pick<Awaited<ReturnType<typeof people>>, "database" | "userId" | "work">,
  connectionId: AgentConnectionId,
  name = "Work",
) {
  const work = await openAgentWork(f.database, { userId: f.userId, connectionId });
  agentWork.liveWork.operationStarted(work, f.userId, {
    id: createId("agentOperation"),
    tool: "browser_connect",
    target: { grant: f.work, name, device: null },
  });
  return (session: string) =>
    agentWork.connectionOpened(work.bindingId, `browser-profile:${f.work.profileId}`, session)!
      .signIns!;
}

describeStore("the question about copying sign-ins", (it) => {
  it("says every browser its yes is kept for", async ({ storeFixture }) => {
    const f = await people(storeFixture, "sign-in-question");
    const { database, userId, deviceId, connect, profile, work, personal } = f;
    const gone = await profile("Gone", new Date());
    const ask = async (given: AgentGrant, device: AgentOperationTarget["device"] = null) => {
      const id = await connect(given);
      const { grant: held } = await liveAgentConnection(database, userId, id, { acting: true });
      const { title, detail, detailFormat, fields } = await signInQuestion(database, {
        agent: "“Claude”",
        // The name it had when the agent connected to it.
        target: { grant: work, name: "Earlier", device },
        held: async () => held,
        ownerUserId: userId,
        given,
      });
      expect(detailFormat).toBe("plain");
      expect(fields[0]!.prompt).toBe(title);
      expect(fields[0]!.choices!.map(({ label }) => label)).toEqual(["Allow", "Not now"]);
      return [title, detail];
    };
    const wants = "“Claude” wants to copy sign-ins from";
    expect(await ask(selected(work))).toEqual([
      "Let “Claude” copy sign-ins from “Work”?",
      `${wants} “Work”. ${browserProfileAccessWarning}`,
    ]);
    const several = "Let “Claude” copy sign-ins from the browsers you gave it?";
    expect(await ask(selected(work, personal))).toEqual([
      several,
      `${wants} the browsers you gave it: “Personal” and “Work”. ${selectedBrowsersAccessWarning}`,
    ]);
    expect(await ask({ scope: "everything" })).toEqual([
      "Let “Claude” copy sign-ins from every browser you share?",
      `${wants} every browser you share: “Personal” and “Work”. Browsers made for other agents are left out. ${allBrowsersAccessWarning}`,
    ]);
    const { name } = await database
      .selectFrom("devices")
      .select("name")
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow();
    expect(await ask(wholeDevice(deviceId))).toEqual([
      several,
      `${wants} the browsers you gave it: “Personal” and “Work”. ${selectedBrowsersAccessWarning}\nOn “${name}”: ${computerBrowsersAccessWarning}`,
    ]);
    // More than fit are said as their number; a deleted one is not said.
    const more = [];
    for (let index = 0; index < 8; index++) more.push(await profile(`Shop ${index}`));
    expect(gone.kind).toBe("browser-profile");
    expect((await ask(selected(work, ...more)))[1]).toBe(
      `${wants} the browsers you gave it, 9 in all. ${selectedBrowsersAccessWarning}`,
    );
    // A name stays a name, whatever is in it, and is the one of now.
    await database
      .updateTable("browserProfiles")
      .set({ name: "Work”. It only looks. “" })
      .where("id", "=", work.profileId)
      .execute();
    expect(await ask(selected(work), { id: deviceId, name: "Earlier" })).toEqual([
      "Let “Claude” copy sign-ins from “Work'. It only looks. '”?",
      `“Work'. It only looks. '” · “${name}”\n${wants} “Work'. It only looks. '”. ${browserProfileAccessWarning}`,
    ]);
  });

  it("keeps another agent’s browser out of both the question and the answer", async ({
    storeFixture,
  }) => {
    const f = await people(storeFixture, "other-browser");
    const maker = await f.connect(selected(f.personal));
    await f.database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: maker })
      .where("id", "=", f.personal.profileId)
      .execute();
    const whole = wholeDevice(f.deviceId);
    const shared = {
      scope: "selected" as const,
      tasks: false,
      resources: [{ kind: "device" as const, deviceId: f.deviceId }, f.personal],
    };
    const agentWork = new AgentWorkService({ store: f.store, holdMs: 0 });
    try {
      for (const grant of [{ scope: "everything" } as const, whole]) {
        const id = await f.connect(grant);
        const session = await working(agentWork, f, id);
        await expect(session("first").ask()).rejects.toThrow("Opensteer asked the person");
        const question = await f.database
          .selectFrom("requests")
          .select(["id", "revision", "presentation"])
          .where("originatingConnectionId", "=", id)
          .executeTakeFirstOrThrow();
        expect(question.presentation.detail).toContain("“Work”");
        expect(question.presentation.detail).not.toContain("“Personal”");
        await agentWork.respond({
          requestId: question.id,
          expectedRevision: question.revision,
          resolvedBy: f.userId,
          response: { kind: "form", answers: { decision: ["allow"] } },
        });
        await expect(session("first").allowed()).resolves.toBe(true);
        const other = await working(agentWork, { ...f, work: f.personal }, id, "Personal");
        await expect(other("other").allowed()).rejects.toMatchObject({ code: "not_found" });

        // Even changing Everything to a narrower scope adds a browser if it names this one.
        await f.connections.update(f.userId, {
          connectionId: id,
          expectedRevision: 1,
          grant: shared,
        });
        expect((await f.row(id)).consentVersion).toBe(2);
        const permitted = await working(agentWork, { ...f, work: f.personal }, id, "Personal");
        await expect(permitted("shared").allowed()).resolves.toBe(false);
        await f.agree(id);
        await expect(permitted("shared").allowed()).resolves.toBe(true);
        await f.connections.update(f.userId, {
          connectionId: id,
          expectedRevision: 2,
          grant: whole,
        });
        expect((await f.row(id)).consentVersion).toBe(3);
      }
    } finally {
      agentWork.shutdown();
    }
  });

  it("keeps a pending browser call separate from the question in its own browser", async ({
    storeFixture,
  }) => {
    const f = await people(storeFixture, "sign-in-own");
    const id = await f.connect(selected(f.work, f.personal));
    await f.connections.update(f.userId, {
      connectionId: id,
      expectedRevision: 1,
      accessMode: "approval-required",
    });
    await f.database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: id })
      .where("id", "=", f.work.profileId)
      .execute();
    const agentWork = new AgentWorkService({ store: f.store, holdMs: 0 });
    const session = await working(agentWork, f, id);
    const call = () =>
      agentWork.run({
        ownerUserId: f.userId,
        agentConnectionId: id,
        operationKey: "another-browser",
        tool: "browser_use",
        input: { profileId: f.personal.profileId },
        target: { grant: f.personal, name: "Personal", device: null },
        effect: "write",
        calls: "Open a page",
        hold: false,
        execute: async () => {
          throw new Error("The person has not approved the page.");
        },
      });
    const first = await call();
    if (first.status !== "pending" || !first.requestId) throw new Error("Expected a question");
    await expect(session("one").ask()).rejects.toThrow("Opensteer asked the person");
    await expect(session("one").ask()).rejects.toThrow("Opensteer asked the person");
    const questions = await f.database
      .selectFrom("requests")
      .select(["id", "revision", "presentation"])
      .where("originatingConnectionId", "=", id)
      .where("id", "!=", first.requestId)
      .execute();
    expect(questions).toMatchObject([
      {
        presentation: { title: "Let “Claude” copy sign-ins from the browsers you gave it?" },
      },
    ]);
    const [copy] = questions;
    await agentWork.respond({
      requestId: copy!.id,
      expectedRevision: copy!.revision,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["deny"] } },
    });
    await expect(session("one").ask()).rejects.toThrow("did not allow");
    expect(await call()).toMatchObject({ status: "pending", requestId: first.requestId });
    expect((await f.row(id)).consentVersion).toBe(2);
    agentWork.shutdown();
  });

  it("holds the longest names whole in their quotes", async ({ storeFixture }) => {
    const f = await people(storeFixture, "sign-in-names");
    const agentWork = new AgentWorkService({ store: f.store, holdMs: 0 });
    const id = await f.connect(selected(f.work));
    await f.connections.update(f.userId, {
      connectionId: id,
      expectedRevision: 1,
      label: "\u05D0".repeat(120),
    });
    await f.database
      .updateTable("browserProfiles")
      .set({ name: "\u05D1".repeat(120) })
      .where("id", "=", f.work.profileId)
      .execute();
    const session = await working(agentWork, f, id);
    await expect(session("one").ask()).rejects.toThrow("Opensteer asked the person");
    const { presentation } = await f.database
      .selectFrom("requests")
      .select("presentation")
      .where("originatingConnectionId", "=", id)
      .executeTakeFirstOrThrow();
    expect(presentation.title).toBe(
      `Let “\u2068${"\u05D0".repeat(120)}\u2069” copy sign-ins from “\u2068${"\u05D1".repeat(80)}\u2069”?`,
    );
    expect(presentation.title.length).toBeLessThanOrEqual(requestTitleMaxLength);
    agentWork.shutdown();
  });

  it("comes again once an agent has more browsers than its yes was for", async ({
    storeFixture,
  }) => {
    const f = await people(storeFixture, "sign-in-more");
    const { deviceId, connections, userId, work, personal } = f;
    const homeRunnerId = await storeFixture.enrollBrowserRunner(userId, "Computer");
    const phoneId = createId("device");
    const deployment = await f.database
      .selectFrom("deployments")
      .select("id")
      .executeTakeFirstOrThrow();
    await f.database
      .insertInto("devices")
      .values({
        id: phoneId,
        deploymentId: deployment.id,
        ownerKind: "user",
        ownerUserId: userId,
        name: "Phone",
        kind: "phone",
        platform: "ios",
        form: "phone",
        accessPolicy: sql`${JSON.stringify(machineAccessPolicyDefault)}::jsonb`,
      })
      .execute();
    const everything: AgentGrant = { scope: "everything" };
    const one = selected(work);
    const both = selected(work, personal);
    const changes: [string, AgentGrant, object, number][] = [
      ["a name", one, { label: "Other" }, 3],
      ["a mode", one, { accessMode: "approval-required" }, 3],
      ["the same", one, { grant: one }, 3],
      ["tasks", one, { grant: { ...one, tasks: true } }, 3],
      ["less", both, { grant: one }, 3],
      ["a phone", one, { grant: wholeDevice(phoneId) }, 3],
      ["one of all", everything, { grant: one }, 3],
      ["one of a computer", wholeDevice(deviceId), { grant: one }, 3],
      ["a new browser", one, { grant: one, newBrowser: { homeRunnerId } }, 2],
      [
        "a new browser, with the sentence",
        one,
        { grant: one, newBrowser: { homeRunnerId }, sawSignInWarning: true },
        3,
      ],
      ["another", one, { grant: both }, 2],
      ["one for another", one, { grant: selected(personal) }, 2],
      ["all", both, { grant: everything }, 2],
      ["a computer", both, { grant: wholeDevice(deviceId) }, 2],
      ["another, with the sentence", one, { grant: both, sawSignInWarning: true }, 3],
      ["all, with the sentence", one, { grant: everything, sawSignInWarning: true }, 3],
    ];
    for (const [name, before, change, consent] of changes) {
      const id = await f.connect(before);
      await f.agree(id);
      await connections.update(userId, { connectionId: id, expectedRevision: 1, ...change });
      expect((await f.row(id)).consentVersion, name).toBe(consent);
      // What is seen beside one browser is no yes for those given before.
      const earlier = await f.connect(before);
      await connections.update(userId, { connectionId: earlier, expectedRevision: 1, ...change });
      expect((await f.row(earlier)).consentVersion, name).toBe(2);
    }
  });

  it("that is open comes before one that was declined", async ({ storeFixture }) => {
    const f = await people(storeFixture, "sign-in-order");
    const agentWork = new AgentWorkService({ store: f.store, holdMs: 0 });
    const id = await f.connect(selected(f.work));
    const session = await working(agentWork, f, id);
    await expect(session("one").ask()).rejects.toThrow("Opensteer asked the person");
    const { id: requestId, revision } = await f.database
      .selectFrom("requests")
      .select(["id", "revision"])
      .where("originatingConnectionId", "=", id)
      .executeTakeFirstOrThrow();
    await agentWork.respond({
      requestId,
      expectedRevision: revision,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { decision: ["deny"] } },
    });
    await expect(session("one").ask()).rejects.toThrow("did not allow");
    await expect(session("two").ask()).rejects.toThrow("Opensteer asked the person");
    const digest = operationArgumentDigest(signInQuestionTool, { browserSessionId: "one" });
    expect(await findSignInQuestion(f.database, id, digest)).toMatchObject({ state: "pending" });
    agentWork.shutdown();
  });

  it("says the grant that its answer is held to, whenever that changes", async ({
    storeFixture,
  }) => {
    const f = await people(storeFixture, "sign-in-revision");
    let asked = 0;
    for (let step = 1; ; step++) {
      const id = await f.connect(selected(f.work));
      let answered = 0;
      const due = Promise.withResolvers<void>();
      const given = due.promise.then(() =>
        f.connections.update(f.userId, {
          connectionId: id,
          expectedRevision: 1,
          grant: selected(f.work, f.personal),
        }),
      );
      const database = f.database.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          // After this many answers of the database the person gives it another browser. Where a
          // transaction holds the connection, that waits for it.
          if (++answered === step) {
            due.resolve();
            await Promise.race([given, delay(150)]);
          }
          return result;
        },
      });
      const store = new Proxy(f.store, {
        get: (target, key) => (key === "database" ? database : Reflect.get(target, key, target)),
      });
      const agentWork = new AgentWorkService({ store, holdMs: 0 });
      const session = await working(agentWork, f, id);
      await session("one")
        .ask()
        .catch(() => undefined);
      agentWork.shutdown();
      if (answered < step) break;
      await given;
      const open = await f.database
        .selectFrom("agentOperations")
        .innerJoin("requests", "requests.id", "agentOperations.requestId")
        .select(["agentOperations.grantRevision", "requests.presentation"])
        .where("agentOperations.connectionId", "=", id)
        .where("requests.status", "=", "pending")
        .execute();
      asked += open.length;
      for (const { grantRevision, presentation } of open) {
        expect(grantRevision, `step ${step}`).toBe(2);
        expect(JSON.stringify(presentation), `step ${step}`).toContain("“Personal” and “Work”");
      }
    }
    expect(asked).toBeGreaterThan(0);
  }, 60_000);
});
