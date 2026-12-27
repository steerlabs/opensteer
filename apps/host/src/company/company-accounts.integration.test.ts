import {
  chosenOn,
  createId,
  ModelSelectionSchema,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { listProvidedAccounts, personalComputerGrant, setProvidedState } from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import {
  describeStore,
  enrollTestRunner,
  testContinuationIdentity,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import {
  HarnessInstanceCatalogSchema,
  RunnerHarnessDriverSchema,
  type HarnessInstanceCatalog,
} from "@opensteer/protocol";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { expect, vi } from "vitest";
import { FollowingWork } from "../main-computer/following-work.js";
import { CompanyAccounts, type CompanyAccountsOptions } from "./company-accounts.js";
import type { CompanyAccountReport } from "./company-state.js";

const engine = "native";
const account = {
  name: "Acme AI",
  engine,
  source: "openai-compatible",
  baseUrl: "https://ai.acme.com/v1",
  secret: "acme-ai",
};
const rules = (more: object = {}, others: object = {}) => ({
  name: "Acme",
  accounts: { ai: { ...account, ...more }, ...others },
});
const secrets = { "acme-ai": "sk-first" };

/** A main computer whose engine takes a key, and says of each account what a test tells it to. */
async function mainComputer(
  { database, store, createRunFixture }: StoreFixture,
  suffix: string,
  /** The Home knows of its lease, and nobody has to resume it. */
  started = true,
) {
  const own = await createRunFixture(suffix);
  const { environmentId } = own;
  const driver = RunnerHarnessDriverSchema.parse({
    accessModes: ["full-access"],
    driverKind: engine,
    readiness: "configured",
    sources: [
      {
        fields: [{ id: "baseUrl", kind: "url", label: "Address" }],
        kind: "compatible-endpoint",
        label: "Gateway",
        modelSettings: true,
        quota: "none",
        sourceId: "openai-compatible",
        stateKinds: ["isolated"],
        unattended: { methodId: "gateway-key" },
      },
      {
        kind: "first-party",
        label: "OpenAI",
        quota: "none",
        sourceId: "openai",
        stateKinds: ["isolated"],
        unattended: { methodId: "gateway-key" },
      },
    ],
  });
  const computer = {
    attached: true,
    drivers: [driver],
    models: ["gpt-6-sol", "gpt-6-luna"],
    /** The accounts it was given, by the revision of their settings. */
    knows: new Map<HarnessInstanceId, number>(),
    /** What it keeps of each account besides the key, such as its conversations. */
    profiles: new Set<HarnessInstanceId>(),
    /** The service each sign-out was for. */
    signedOut: [] as string[],
    /** Whether Runs were sent to the account at each sign-out and sign-in. */
    settled: [] as boolean[],
    /** By address or key: what the provider answers to it. */
    refuses: new Map<string, { status: "error" | "unavailable"; detail: string }>(),
    hangs: new Set<string>(),
    /** Happens once, while an engine is asked what its account offers. */
    meanwhile: (): void => undefined,
    /** It signs nothing out just now, and answers so. */
    busy: false,
    /** What each account's engine holds. */
    keys: new Map<HarnessInstanceId, string>(),
    submissions: 0,
    /** The name under which it reaches itself. */
    here: "localhost",
    /** One it can't look up now. */
    unknown: "",
    /** Whether this Home is the main computer, whether it is being copied, and who a seal waits for. */
    speaks: "yes" as "yes" | "held" | "no",
    sealed: false,
    changing: 0,
  };
  const waiting = new Set<HarnessInstanceId>();
  type Harness = Parameters<CompanyAccountsOptions["authentication"]["ensure"]>[0]["harness"];
  const address = (harness: Harness) =>
    (harness.config as { baseUrl?: string }).baseUrl ?? harness.sourceId;
  /** As a real one, it answers nothing about settings it was not given yet. */
  const known = (harness: Harness) => {
    const revision = computer.knows.get(harness.id) ?? harness.runtimeRevision;
    if (revision !== harness.runtimeRevision) throw new Error("Not these settings");
  };
  const busy = { detail: "This AI engine is busy", status: "failed" };
  const envelope = (authentication: object) =>
    ({ authentication, environmentStatus: "connected" }) as never;
  const catalog = (harness: Harness): HarnessInstanceCatalog => {
    const key = computer.keys.get(harness.id);
    const refusal = computer.refuses.get(address(harness)) ?? computer.refuses.get(key ?? "");
    const common = { driverKind: engine, harnessInstanceId: harness.id };
    if (!key || refusal)
      return HarnessInstanceCatalogSchema.parse({
        ...common,
        detail: "Add a key",
        models: [],
        status: "authentication-required",
        ...refusal,
      });
    return HarnessInstanceCatalogSchema.parse({
      ...common,
      continuationIdentity: testContinuationIdentity,
      models: computer.models.map((modelId, index) => ({
        displayName: modelId,
        isDefault: index === 0,
        modelId,
        options: [],
        providerId: "openai",
      })),
      signInAgeMs: 0,
      status: "ready",
    });
  };
  const reports: (readonly CompanyAccountReport[])[] = [];
  const errors: unknown[] = [];
  const clock = new ManualClock(Date.now());
  const syncDefinitions = async () => {
    const all = await store.listHarnessInstances({ environmentIds: [environmentId] });
    computer.knows = new Map(all.map((row) => [row.id, row.runtimeRevision]));
  };
  const accounts: CompanyAccounts = new CompanyAccounts({
    store,
    catalogs: store,
    definitions: { syncDefinitions },
    runners: {
      identityForEnvironment: (id: EnvironmentId) =>
        computer.attached && id === environmentId
          ? ({
              connectionGeneration: 1,
              modules: { agents: { harnessDrivers: computer.drivers } },
            } as never)
          : undefined,
      inspectHarnesses: async (_id, harnesses) => {
        const { meanwhile } = computer;
        computer.meanwhile = () => undefined;
        meanwhile();
        return harnesses.map((harness) => {
          known(harness);
          return catalog(harness);
        });
      },
    },
    authentication: {
      ensure: async ({ harness }, signal) => {
        known(harness);
        computer.settled.push(accounts.isSettled(harness.id));
        if (computer.hangs.has(address(harness)))
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("aborted"))),
          );
        waiting.add(harness.id);
        return envelope({
          challenge: { inputLabel: "Key", kind: "secret-input" },
          methodId: "gateway-key",
          status: "pending",
        });
      },
      read: async () => envelope({ status: "ready" }),
      submit: async ({ harness }, value) => {
        expect(waiting.delete(harness.id)).toBe(true);
        computer.submissions += 1;
        computer.keys.set(harness.id, value);
        computer.profiles.add(harness.id);
        return envelope({ status: "ready" });
      },
      logout: async ({ harness }) => {
        known(harness);
        computer.settled.push(accounts.isSettled(harness.id));
        if (computer.busy) return envelope(busy);
        computer.signedOut.push(address(harness));
        computer.keys.delete(harness.id);
        return envelope({ status: "not-started" });
      },
      remove: async ({ harness }) => {
        if (computer.busy) return envelope(busy);
        computer.keys.delete(harness.id);
        computer.profiles.delete(harness.id);
        return envelope({ status: "not-started" });
      },
    },
    mainEnvironment: async () => environmentId,
    leadsHere: async (url) => {
      const { hostname } = new URL(url);
      return hostname === computer.unknown ? undefined : hostname === computer.here;
    },
    digestKey: Buffer.alloc(32, 1),
    report: (_applied, report) => reports.push(report),
    wakeExecution: vi.fn(),
    mainComputer: async () => computer.speaks,
    admit: () => {
      if (computer.sealed) return undefined;
      computer.changing += 1;
      return () => void (computer.changing -= 1);
    },
    onError: (error) => errors.push(error),
    clock,
  });
  const rows = async () =>
    (await store.listHarnessInstances({ environmentIds: [environmentId] })).filter(
      (row) => row.providedBy !== null,
    );
  /** The rules in force from here on, and what became of them. */
  const apply = async (settings: object | null, given: Record<string, string> = secrets) => {
    putCompanyInForce(database, settings, { secrets: given });
    await accounts.settled();
    return reports.at(-1);
  };
  /** Puts a task of the fixture on an account, with one of its models. */
  const choose = (threadId: ThreadId, id: HarnessInstanceId, modelId: string) =>
    database
      .updateTable("threads")
      .set({ harnessInstanceId: id, modelSelection: JSON.stringify(pick(modelId)) as never })
      .where("id", "=", threadId)
      .execute();
  const chosen = async (threadId: ThreadId) => {
    const task = await database
      .selectFrom("threads")
      .select(["harnessInstanceId", "modelSelection"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    return [task.harnessInstanceId, task.modelSelection.modelId];
  };
  /** The computer has this Run, on this account; then it is done with it. */
  const works = (runId: RunId, id: HarnessInstanceId) =>
    database.updateTable("runs").set({ harnessInstanceId: id }).where("id", "=", runId).execute();
  const ends = (runId: RunId) =>
    database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", runId)
      .execute();
  if (started) accounts.start();
  return {
    ...own,
    accounts,
    apply,
    choose,
    chosen,
    clock,
    computer,
    ends,
    errors,
    reports,
    rows,
    works,
  };
}
const pick = (modelId: string) =>
  ModelSelectionSchema.parse({ modelId, options: {}, providerId: "openai" });

/** The same Home just after another computer became its main one, which is not connected yet. */
async function movedHome(f: StoreFixture, suffix: string) {
  const main = await mainComputer(f, suffix);
  main.computer.attached = false;
  await f.enablePersonalRemoteAccess();
  const former = createId("environment");
  await enrollTestRunner(f.store, {
    allowedModules: personalComputerGrant,
    createdBy: main.userId,
    environmentId: former,
    name: "Former computer",
    runnerId: createId("runner"),
    runnerKind: "local",
    tokenSuffix: suffix,
  });
  const both = { b: { ...account, name: "Acme B" } };
  await main.apply(rules({ default: true }, both));
  /** What the company gave the former one, as it was there. */
  const there = async (providedBy: string, name: string, enabled = true) => {
    const { id } = await f.store.createHarnessInstance({
      config: { baseUrl: account.baseUrl },
      driverKind: main.harnessInstance.driverKind,
      enabled,
      environmentId: former,
      name,
      providedBy,
      sourceId: account.source,
      stateKind: "isolated",
    });
    await setProvidedState(f.database, id, {
      providedDigest: "there",
      providedStart: providedBy === "ai",
    });
    return id;
  };
  const ai = await there("ai", "Acme AI");
  const b = await there("b", "Acme B", false);
  /** A task that follows, with a message queued in it. */
  const task = await f.createRunFixture(`${suffix}-task`);
  await commitPersonalMutation(f.database, (tx) =>
    tx
      .updateTable("threads")
      .set({ environmentId: former, harnessInstanceId: ai, followsMainComputer: true })
      .where("id", "=", task.threadId)
      .execute(),
  );
  const queued = await f.enqueueHumanTrigger({
    requestedBy: main.userId,
    threadId: task.threadId,
    content: [{ type: "text", text: "Go on" }],
    idempotencyKey: `${suffix}-queued`,
  });
  const run = async () => {
    const { status, harnessInstanceId } = await f.database
      .selectFrom("runs")
      .select(["status", "harnessInstanceId"])
      .where("id", "=", queued.run.id)
      .executeTakeFirstOrThrow();
    return [status, harnessInstanceId];
  };
  const pass = async () => {
    main.accounts.wake();
    await main.accounts.settled();
  };
  /** The company's accounts still on the former computer. */
  const left = async () =>
    (await listProvidedAccounts(f.database))
      .filter((row) => row.environmentId === former && !row.removedAt)
      .map(({ id }) => id);
  return { ...main, both, former: { ai, b }, left, pass, run };
}

describeStore("The pass over a company's AI accounts", (it) => {
  it("makes, signs in, renews, moves and takes back an account as the rules say", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-life");
    onTestFinished(() => main.accounts.close());
    const { computer, apply, rows } = main;
    const made = await apply(rules());
    const [first] = await rows();
    const ready = [{ id: first!.id, key: "ai", name: "Acme AI", state: "ready" }];
    expect(made).toEqual(ready);
    expect(first).toMatchObject({
      config: { baseUrl: account.baseUrl },
      driverKind: engine,
      enabled: true,
      name: "Acme AI",
      providedBy: "ai",
      sourceId: "openai-compatible",
      stateKind: "isolated",
    });
    expect([...computer.keys]).toEqual([[first!.id, "sk-first"]]);

    // Rules that say the same of it leave it alone; a name and sizes change in place.
    expect(await apply(rules({ models: { "gpt-6-luna": {} } }))).toEqual(ready);
    expect(computer.submissions).toBe(1);
    expect(
      await apply(rules({ name: "Acme", models: { "gpt-6-luna": { contextWindow: 9_000 } } })),
    ).toMatchObject([{ name: "Acme", state: "ready" }]);
    expect(await rows()).toMatchObject([
      {
        id: first!.id,
        name: "Acme",
        config: { models: { "gpt-6-luna": { contextWindow: 9_000 } } },
      },
    ]);
    expect(computer.submissions).toBe(1);

    // A new key: the same account signs in again.
    expect(await apply(rules(), { "acme-ai": "sk-second" })).toEqual(ready);
    expect([...computer.keys]).toEqual([[first!.id, "sk-second"]]);

    // Another address, then another service: the same account, signed out of the one before it.
    const second = { "acme-ai": "sk-second" };
    const baseUrl = "https://ai2.acme.com/v1";
    expect(await apply(rules({ baseUrl }), second)).toEqual(ready);
    expect(await rows()).toMatchObject([{ id: first!.id, config: { baseUrl } }]);
    expect(await apply(rules({ baseUrl: undefined, source: "openai" }), second)).toEqual(ready);
    expect(await rows()).toMatchObject([{ id: first!.id, config: {}, sourceId: "openai" }]);
    expect(computer.signedOut).toEqual([account.baseUrl, baseUrl]);
    expect([...computer.keys]).toEqual([[first!.id, "sk-second"]]);
    expect(computer.profiles).toEqual(new Set([first!.id]));

    // The rules end: the list is empty and so is the computer.
    expect(await apply(null)).toEqual([]);
    expect(await rows()).toEqual([]);
    expect(computer.keys.size).toBe(0);
    expect(computer.profiles.size).toBe(0);
    expect(main.errors).toEqual([]);
  });

  it("sets up nothing before the Home knows of its lease, or its owner resumed a restored one", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-restored", false);
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, computer, reports, rows } = main;
    await apply(rules());
    // Its computer attaches, and an account of it answers.
    accounts.wake();
    await accounts.settled();
    expect([await rows(), reports, computer.submissions]).toEqual([[], [], 0]);
    accounts.start();
    await accounts.settled();
    expect(await rows()).toHaveLength(1);
    expect(computer.submissions).toBe(1);
  });

  it("changes nothing on a Home that is being copied, moved away, or may not be the main one", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-standing");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, computer, reports, rows } = main;
    const stands = async (speaks: typeof computer.speaks, sealed = false) => {
      Object.assign(computer, { sealed, speaks });
      // As its lease or the end of the move does.
      accounts.wake();
      await accounts.settled();
      return [await rows(), reports.length, computer.submissions, computer.keys.size];
    };
    await stands("yes", true);
    await apply(rules());
    for (const [speaks, sealed] of [
      ["yes", true],
      ["held", false],
      ["no", false],
    ] as const)
      expect(await stands(speaks, sealed)).toEqual([[], 0, 0, 0]);

    // A move waits for the pass that is under way.
    let changing = 0;
    computer.meanwhile = () => void ({ changing } = computer);
    expect(await stands("yes")).toEqual([[expect.anything()], 1, 1, 1]);
    expect([changing, computer.changing]).toEqual([1, 0]);

    // What the company gives no more stays as well until then.
    computer.sealed = true;
    await apply(null);
    for (const [speaks, sealed] of [
      ["yes", true],
      ["held", false],
      ["no", false],
    ] as const)
      expect(await stands(speaks, sealed)).toEqual([[expect.anything()], 1, 1, 1]);
    expect(await stands("yes")).toEqual([[], 2, 1, 0]);
    expect(main.errors).toEqual([]);
  });

  it("does nothing for a person without a company", async ({ storeFixture, onTestFinished }) => {
    const main = await mainComputer(storeFixture, "accounts-none");
    onTestFinished(() => main.accounts.close());
    main.accounts.wake();
    expect(await main.accounts.settled()).toBe(0);
    // Nor does any time that passes start something.
    main.clock.advanceBy(24 * 60 * 60_000);
    expect(await main.accounts.settled()).toBe(0);
    expect(main.reports).toEqual([]);
  });

  it("says what is wrong in its own words, tries again, and lets no account hold up another", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-problems");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, clock, computer } = main;
    const said = (reports: readonly CompanyAccountReport[] | undefined) =>
      Object.fromEntries(
        (reports ?? []).map(({ key, state, code, problem }) => [key, [state, code, problem]]),
      );
    const at = (name: string, more: object = {}) => ({
      ...account,
      name,
      baseUrl: `https://${name.toLowerCase()}.acme.com/v1`,
      ...more,
    });
    computer.refuses.set("https://refused.acme.com/v1", {
      detail: "refused.acme.com did not return a model list: it answered HTTP 401 for sk-first",
      status: "unavailable",
    });
    computer.refuses.set("https://away.acme.com/v1", {
      detail: "away.acme.com did not return a model list: fetch failed",
      status: "error",
    });
    const reports = await apply({
      name: "Acme",
      accounts: {
        away: at("Away"),
        empty: at("Empty", { models: { "not-offered": {} } }),
        fine: at("Fine"),
        keyless: at("Keyless", { secret: "missing" }),
        other: at("Other", { engine: "elsewhere" }),
        refused: at("Refused"),
        strange: at("Strange", { source: "strange-compatible" }),
      },
    });
    expect(said(reports)).toEqual({
      away: ["error", "account-unreachable", "Away can't be reached from this computer right now."],
      empty: ["error", "account-no-models", "Empty offers none of the models it should."],
      fine: ["ready", undefined, undefined],
      keyless: ["error", "account-secret-missing", "There is no key from Acme for Keyless."],
      other: [
        "error",
        "account-engine-missing",
        "Elsewhere is missing or can't start on this computer.",
      ],
      refused: ["error", "account-refused", "The key for Refused was refused."],
      strange: [
        "error",
        "account-engine-outdated",
        "This version of Opensteer can't sign Native in to Strange.",
      ],
    });
    // One with a row leads there, in trouble too; one that never got a row does not.
    const rowed = (reports ?? []).filter((item) => "id" in item).map(({ key }) => key);
    expect(rowed).toEqual(["away", "empty", "fine", "refused"]);
    // It comes back by itself.
    computer.refuses.clear();
    await vi.waitFor(
      async () => {
        clock.advanceBy(5_000);
        await accounts.settled();
        const states = said(main.reports.at(-1));
        expect([states.away?.[0], states.refused?.[0]]).toEqual(["ready", "ready"]);
      },
      { timeout: 60_000 },
    );
    expect(JSON.stringify([main.reports, main.errors.map(String)])).not.toContain("sk-first");
  });

  it("never sends a key, nor a chat, to a program on the person's own computer", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-here");
    onTestFinished(() => main.accounts.close());
    const { apply, computer, rows } = main;
    computer.here = "ai.acme.example";
    const here = {
      key: "ai",
      name: "Acme AI",
      state: "error",
      code: "account-own-computer",
      problem:
        "Acme AI would lead to a program on this computer, which a company's account never uses.",
    };
    // From the start it is never made, so nothing here is asked with its key.
    const away = { baseUrl: "https://ai.acme.example/v1" };
    expect(await apply(rules(away))).toEqual([here]);
    expect(await rows()).toEqual([]);
    expect([computer.submissions, computer.knows.size]).toEqual([0, 0]);
    // One that moves here is signed out, and is back with an address elsewhere.
    expect(await apply(rules())).toMatchObject([{ state: "ready" }]);
    const [made] = await rows();
    expect(await apply(rules(away))).toEqual([{ ...here, id: made!.id }]);
    expect(computer.keys.size).toBe(0);
    expect(computer.signedOut).toEqual([account.baseUrl]);
    expect(await apply(rules())).toMatchObject([{ id: made!.id, state: "ready" }]);
    expect([...computer.keys]).toEqual([[made!.id, "sk-first"]]);
    expect(main.errors).toEqual([]);
  });

  it("stops one that only a later version can sign in to, and leaves the others be", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-later");
    onTestFinished(() => main.accounts.close());
    const { apply, computer, rows } = main;
    const other = { ...account, name: "Other" };
    await apply(rules({}, { other }));
    const [made] = (await rows()).filter(({ providedBy }) => providedBy === "ai");
    const later = { secret: undefined, signIn: { with: "workload" } };
    const said = {
      key: "ai",
      name: "Acme AI",
      state: "error",
      code: "opensteer-outdated",
      problem: "Acme AI needs a newer Opensteer on this computer.",
    };
    // Its key goes, and its row stays with its tasks, for the day this Opensteer is updated.
    expect(await apply(rules(later, { other }))).toEqual([
      { ...said, id: made!.id },
      expect.objectContaining({ key: "other", state: "ready" }),
    ]);
    expect(computer.keys.has(made!.id)).toBe(false);
    expect(storeFixture.store.company.account("ai")).toMatchObject({ withheld: "later" });
    expect(await apply(rules({}, { other }))).toMatchObject([
      { id: made!.id, state: "ready" },
      { key: "other", state: "ready" },
    ]);
    expect(main.errors).toEqual([]);
  });

  it("forgets the key of one that moved to a service this version can't sign in to", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-moved");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, computer, ends, rows, works } = main;
    await apply(rules());
    const [made] = await rows();
    const { run } = await storeFixture.startRunFixture("accounts-moved-run");
    await works(run.id, made!.id);
    const next = { baseUrl: "https://next.acme.com/v1", secret: "acme-next" };
    const said = {
      key: "ai",
      id: made!.id,
      name: "Acme AI",
      state: "error",
      code: "account-engine-outdated",
      problem: expect.stringMatching(/^This version of Opensteer can't sign .+ in to Acme AI\.$/u),
    };
    // A source of a later version, and an address on a source that takes none here. The gateway of
    // before is in the rules no more, so its work stops, and then its key goes.
    const moved = (source: string) => apply(rules({ ...next, source }), { "acme-next": "sk-next" });
    expect(await moved("acme-next")).toEqual([said]);
    const stops = await storeFixture.database
      .selectFrom("commands")
      .select("authoritySource")
      .where("runId", "=", run.id)
      .where("type", "=", "run.interrupt")
      .execute();
    expect(stops).toMatchObject([{ authoritySource: { kind: "account-withdrawn" } }]);
    await ends(run.id);
    accounts.workEnded();
    await accounts.settled();
    expect([...computer.keys]).toEqual([]);
    expect(await apply(rules())).toMatchObject([{ id: made!.id, state: "ready" }]);
    expect(await moved("openai")).toEqual([said]);
    expect([...computer.keys]).toEqual([]);
    expect(computer.signedOut).toEqual([account.baseUrl, account.baseUrl]);
    expect(await apply(rules())).toMatchObject([{ id: made!.id, state: "ready" }]);
    expect(main.errors).toEqual([]);
  });

  it("sets up nothing while nobody knows where its address leads, and asks again", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-unknown");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, clock, computer, rows } = main;
    computer.unknown = "ai.acme.com";
    const waits = {
      key: "ai",
      name: "Acme AI",
      state: "error",
      code: "account-unreachable",
      problem: "Acme AI can't be reached from this computer right now.",
    };
    expect(await apply(rules())).toEqual([waits]);
    expect(await rows()).toEqual([]);
    expect(computer.submissions).toBe(0);
    // Looked up at last, it is set up by itself.
    computer.unknown = "";
    clock.advanceBy(5_000);
    await accounts.settled();
    expect(main.reports.at(-1)).toMatchObject([{ key: "ai", state: "ready" }]);
    const [made] = await rows();
    // One that is set up keeps what it has, and takes no address nobody knows.
    computer.unknown = "ai2.acme.com";
    const moved = rules({ baseUrl: "https://ai2.acme.com/v1" });
    expect(await apply(moved)).toEqual([{ ...waits, id: made!.id }]);
    expect(await rows()).toMatchObject([{ id: made!.id, config: { baseUrl: account.baseUrl } }]);
    expect([...computer.keys]).toEqual([[made!.id, "sk-first"]]);
    computer.unknown = "";
    computer.here = "ai2.acme.com";
    clock.advanceBy(5_000);
    await accounts.settled();
    expect(main.reports.at(-1)).toMatchObject([{ code: "account-own-computer" }]);
    expect(computer.keys.size).toBe(0);
    expect(main.errors).toEqual([]);
  });

  it("leaves an account alone that the person turned off, until they want it again", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await mainComputer(storeFixture, "accounts-off");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, computer, rows } = main;
    await apply(rules());
    const [row] = await rows();
    await storeFixture.store.updateHarnessInstance({ id: row!.id, enabled: false });
    const off = [{ id: expect.any(String), key: "ai", name: "Acme AI", state: "off" }];
    expect(await apply(rules(), { "acme-ai": "sk-second" })).toEqual(off);
    expect(computer.submissions).toBe(1);
    expect(await apply(rules({ baseUrl: "https://ai2.acme.com/v1" }))).toEqual(off);
    expect(await rows()).toMatchObject([{ id: row!.id, enabled: false }]);
    await storeFixture.store.updateHarnessInstance({ id: row!.id, enabled: true });
    accounts.wake();
    await accounts.settled();
    expect(main.reports.at(-1)).toMatchObject([{ state: "ready" }]);
  });

  it("moves an account once work under way there ended, and its tasks stay on it", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { createRunFixture, startRunFixture } = storeFixture;
    const main = await mainComputer(storeFixture, "accounts-move");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, choose, chosen, computer, ends, rows, works } = main;
    await apply(rules());
    const [{ id } = { id: undefined as never }] = await rows();
    const task = await createRunFixture("move-task");
    const working = await startRunFixture("move-working");
    await choose(task.threadId, id, "gpt-6-luna");
    await works(working.run.id, id);

    // The computer still works there: that goes on, and so does what starts meanwhile.
    const baseUrl = "https://ai2.acme.com/v1";
    expect(await apply(rules({ baseUrl }))).toMatchObject([{ id, state: "waiting" }]);
    expect(await rows()).toMatchObject([{ id, config: { baseUrl: account.baseUrl } }]);
    expect(computer.signedOut).toEqual([]);
    expect(accounts.isSettled(id)).toBe(true);

    computer.settled = [];
    await ends(working.run.id);
    accounts.workEnded();
    await accounts.settled();
    expect(main.reports.at(-1)).toMatchObject([{ id, state: "ready" }]);
    expect(await rows()).toMatchObject([{ id, config: { baseUrl } }]);
    expect(computer.profiles).toEqual(new Set([id]));
    expect(await chosen(task.threadId)).toEqual([id, "gpt-6-luna"]);
    // Between the two sign-ins nothing is sent to it, and afterwards it is again.
    expect(computer.settled).toEqual([false, false]);
    expect(accounts.isSettled(id)).toBe(true);
  });

  it("makes the account the company marks the last choice once, and forgets it when it goes", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { store } = storeFixture;
    const main = await mainComputer(storeFixture, "accounts-start");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, computer, rows } = main;
    const own = main.harnessInstance.id;
    const choose = () =>
      store.rememberExecutionChoice(main.userId, {
        selection: {
          environmentId: main.environmentId,
          harnessInstanceId: own,
          modelSelection: pick("mine"),
        },
      });
    const history = async () => {
      const names = new Map((await rows()).map((row) => [row.id, row.providedBy]));
      const { history: past } = await store.getExecutionPreferences(main.userId);
      return past.map((choice) =>
        choice.harnessInstanceId === own ? "own" : names.get(choice.harnessInstanceId),
      );
    };
    const marked = (start: "ai" | "b" | null) => ({
      name: "Acme",
      accounts: {
        ai: { ...account, default: start === "ai" },
        b: { ...account, name: "Acme B", default: start === "b" },
      },
    });
    await choose();
    await apply(marked(null));
    expect(await history()).toEqual(["own"]);
    await apply(marked("ai"));
    expect(await history()).toEqual(["ai", "own"]);
    const { history: past } = await store.getExecutionPreferences(main.userId);
    expect(past[0]?.modelSelection).toEqual(pick("gpt-6-sol"));

    // The person's own pick stays, whatever else happens to the account.
    await choose();
    accounts.wake();
    await accounts.settled();
    await apply(marked("ai"), { "acme-ai": "sk-second" });
    await apply(marked("ai"), {});
    await apply(marked("ai"));
    expect(computer.keys.size).toBe(2);
    expect(await history()).toEqual(["own", "ai"]);

    // Another one is marked, then the first again: each time it is news.
    await apply(marked("b"));
    expect(await history()).toEqual(["b", "own", "ai"]);
    await choose();
    await apply(marked("ai"));
    expect(await history()).toEqual(["ai", "own", "b"]);
    // One the company takes back is out of it.
    await apply({ name: "Acme", accounts: { b: account } });
    expect(await history()).toEqual(["own", "b"]);
    await apply(null);
    expect(await history()).toEqual(["own"]);
  });

  it("never makes an account the last choice that the company unmarked while it was set up", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { database, store } = storeFixture;
    const { accounts, apply, computer, userId } = await mainComputer(
      storeFixture,
      "accounts-unmarked",
    );
    onTestFinished(() => accounts.close());
    computer.meanwhile = () => putCompanyInForce(database, rules(), { secrets });
    expect(await apply(rules({ default: true }))).toMatchObject([{ key: "ai", state: "ready" }]);
    expect(await listProvidedAccounts(database)).toMatchObject([{ providedStart: false }]);
    expect((await store.getExecutionPreferences(userId)).history).toEqual([]);
  });

  it("starts new tasks on the account the company marks, also when its model is a free one", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { store } = storeFixture;
    const main = await mainComputer(storeFixture, "accounts-start-free");
    onTestFinished(() => main.accounts.close());
    main.computer.models = ["hy4-flash-free"];
    await store.rememberExecutionChoice(main.userId, {
      selection: {
        environmentId: main.environmentId,
        harnessInstanceId: main.harnessInstance.id,
        modelSelection: pick("mine"),
      },
    });
    await main.apply(rules({ default: true }));
    const [row] = await main.rows();
    const { history } = await store.getExecutionPreferences(main.userId);
    expect(chosenOn(history, main.environmentId)[0]).toMatchObject({
      harnessInstanceId: row!.id,
      modelSelection: pick("hy4-flash-free"),
    });
  });

  it("stops an account whose key is missing, and keeps its row, its tasks and what they said", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { createRunFixture, database, startRunFixture, store } = storeFixture;
    const main = await mainComputer(storeFixture, "accounts-no-key");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, choose, chosen, computer, ends, rows, works } = main;
    await apply(rules());
    const [{ id } = { id: undefined as never }] = await rows();
    const task = await createRunFixture("no-key-task");
    const working = await startRunFixture("no-key-working");
    await choose(task.threadId, id, "gpt-6-luna");
    await works(working.run.id, id);

    const missing = {
      id,
      code: "account-secret-missing",
      problem: "There is no key from Acme for Acme AI.",
      state: "error",
    };
    expect(await apply(rules(), {})).toMatchObject([missing]);
    const stops = await database
      .selectFrom("commands")
      .select("authoritySource")
      .where("runId", "=", working.run.id)
      .where("type", "=", "run.interrupt")
      .execute();
    expect(stops).toMatchObject([
      { authoritySource: { message: "There is no key from Acme for this AI account." } },
    ]);
    const why = async () =>
      (await store.getHarnessCatalog(main.environmentId, id))?.models.map(
        (model) => model.unavailableReason,
      );
    const reason = "There is no key from Acme for this AI account.";
    expect(await why()).toEqual([reason, reason]);
    // The computer forgets the sign-in once its work ended, and once it is there.
    computer.attached = false;
    await ends(working.run.id);
    accounts.workEnded();
    await accounts.settled();
    expect(computer.keys.size).toBe(1);
    computer.attached = true;
    // Nor is it forgotten while the computer only answers that it can't just now.
    computer.busy = true;
    accounts.wake();
    await accounts.settled();
    expect(computer.keys.size).toBe(1);
    computer.busy = false;
    accounts.wake();
    await accounts.settled();
    expect(computer.keys.size).toBe(0);
    expect(computer.profiles).toEqual(new Set([id]));
    expect(await rows()).toMatchObject([{ id, enabled: true }]);
    expect(await chosen(task.threadId)).toEqual([id, "gpt-6-luna"]);

    // IT puts a key there again: the same account, and its tasks go on.
    expect(await apply(rules(), { "acme-ai": "sk-second" })).toMatchObject([
      { id, state: "ready" },
    ]);
    expect([...computer.keys]).toEqual([[id, "sk-second"]]);
    expect(await why()).toEqual([undefined, undefined]);
    // Turned off by the person or not, a key that IT deleted is not kept.
    await store.updateHarnessInstance({ id, enabled: false });
    expect(await apply(rules(), {})).toMatchObject([missing]);
    expect(computer.keys.size).toBe(0);
  });

  it("changes nothing while the company is suspended, also when the Home starts like that", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { database, store } = storeFixture;
    const main = await mainComputer(storeFixture, "accounts-suspended");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, clock, computer, rows } = main;
    await apply(rules());
    const before = await rows();
    const [row] = before;
    const started = await storeFixture.startRunFixture("accounts-suspended-run");
    await database
      .updateTable("runs")
      .set({ harnessInstanceId: row!.id })
      .where("id", "=", started.run.id)
      .execute();
    const reported = main.reports.length;
    const offered = async () =>
      (await store.getHarnessCatalog(main.environmentId, row!.id))?.models.map(
        (model) => model.unavailableReason,
      );
    expect(await offered()).toEqual([undefined, undefined]);

    // With the last good rules, with others, and with none: a Home that started like this.
    for (const settings of [rules(), { name: "Acme" }, null]) {
      putCompanyInForce(database, settings, { suspended: true });
      accounts.wake();
      clock.advanceBy(60 * 60_000);
      await accounts.settled();
      expect(await rows()).toEqual(before);
      expect([...computer.keys]).toEqual([[row!.id, "sk-first"]]);
      const by = settings ? "Acme" : "Your company";
      const why = `${by}'s settings on this computer can't be used right now, so this AI account waits.`;
      expect(await offered()).toEqual([why, why]);
    }
    expect(main.reports).toHaveLength(reported);
    const stops = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", started.run.id)
      .where("type", "=", "run.interrupt")
      .execute();
    expect(stops).toEqual([]);

    // The same rules again: it goes on with the same account, and nobody signs in again.
    expect(await apply(rules())).toMatchObject([{ id: row!.id, state: "ready" }]);
    expect(await offered()).toEqual([undefined, undefined]);
    expect(computer.submissions).toBe(1);
    // Only rules that can be read take it back.
    await apply({ name: "Acme" });
    expect(await rows()).toEqual([]);
  });

  it("stops the work on an account it takes back, and clears its key once the computer is there", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { database, store } = storeFixture;
    const main = await mainComputer(storeFixture, "accounts-withdrawn");
    onTestFinished(() => main.accounts.close());
    const { accounts, apply, computer, rows } = main;
    await apply(rules());
    const [row] = await rows();
    const started = await storeFixture.startRunFixture("accounts-withdrawn-run");
    await database
      .updateTable("runs")
      .set({ harnessInstanceId: row!.id })
      .where("id", "=", started.run.id)
      .execute();

    const before = main.reports.length;
    await apply(null);
    expect(await rows()).toEqual([]);
    const stops = await database
      .selectFrom("commands")
      .select("authoritySource")
      .where("runId", "=", started.run.id)
      .where("type", "=", "run.interrupt")
      .execute();
    expect(stops).toMatchObject([{ authoritySource: { kind: "account-withdrawn" } }]);
    // Its key stays while the computer winds the work down, and the end is not reported yet.
    expect(computer.keys.size).toBe(1);
    expect(main.reports).toHaveLength(before);

    computer.attached = false;
    await database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", started.run.id)
      .execute();
    accounts.wake();
    await accounts.settled();
    expect(computer.keys.size).toBe(1);
    computer.attached = true;
    computer.busy = true;
    accounts.wake();
    await accounts.settled();
    expect(main.reports).toHaveLength(before);
    computer.busy = false;
    accounts.wake();
    await accounts.settled();
    expect(computer.keys.size).toBe(0);
    expect(main.reports.at(-1)).toEqual([]);
    expect((await store.getHarnessInstance(row!.id))?.removedAt).not.toBeNull();
  });

  it("leaves what is on a former main computer until its work and the person's choices went on here", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { store } = storeFixture;
    const main = await movedHome(storeFixture, "accounts-former");
    onTestFinished(() => main.accounts.close());
    const { computer, former, left, pass, rows, run } = main;
    const own = main.harnessInstance.id;
    const choose = (harnessInstanceId: HarnessInstanceId) =>
      store.rememberExecutionChoice(main.userId, {
        selection: {
          environmentId: main.environmentId,
          harnessInstanceId,
          modelSelection: pick("m"),
        },
      });
    // Both came along with the change (`deployment-adoption.ts`). Their own was the last one.
    await choose(former.ai);
    await choose(own);
    const history = async () =>
      (await store.getExecutionPreferences(main.userId)).history.map(
        (choice) => choice.harnessInstanceId,
      );

    // This computer is not there yet: all of it waits, over more than one pass.
    await pass();
    await pass();
    expect(await run()).toEqual(["queued", former.ai]);
    expect(await left()).toEqual([former.ai, former.b]);
    expect(await history()).toEqual([own, former.ai]);

    // Nor can anything go on while it lacks the engine.
    computer.attached = true;
    const { drivers } = computer;
    computer.drivers = [];
    await pass();
    expect(await run()).toEqual(["queued", former.ai]);
    expect(await left()).toEqual([former.ai, former.b]);

    computer.drivers = drivers;
    await pass();
    const made = new Map((await rows()).map((row) => [row.providedBy, row]));
    const here = made.get("ai")!.id;
    expect(made.get("ai")).toMatchObject({ enabled: true });
    // The person had turned this one off, and nothing follows from it.
    expect(made.get("b")).toMatchObject({ enabled: false });
    expect(await left()).toEqual([former.ai]);
    expect(await run()).toEqual(["queued", former.ai]);

    const work = new FollowingWork({
      store,
      connectedBoot: () => null,
      accountsKnown: () => true,
      onAccountAdded: vi.fn(),
      onTakenOver: () => undefined,
      companyAccounts: () => main.accounts.settled(),
      onError: (error) => main.errors.push(error),
    });
    onTestFinished(() => work.close());
    work.wake();
    await work.idle();
    expect(await run()).toEqual(["queued", here]);
    // The company's was their choice before, and is no news here.
    expect(await history()).toEqual([own, here]);
    await pass();
    expect(await left()).toEqual([]);
    expect(await run()).toEqual(["queued", here]);
    expect(await history()).toEqual([own, here]);
    expect(main.errors).toEqual([]);
  });

  it("stops at once what the company withdraws, on a former main computer too", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const main = await movedHome(storeFixture, "accounts-former-withdrawn");
    onTestFinished(() => main.accounts.close());
    const { apply, both, former, left, run } = main;
    // Without its key nothing runs on it, wherever it is. It stays for the day the key is back.
    await apply(rules({ default: true }, both), {});
    expect(await run()).toEqual(["failed", former.ai]);
    expect(await left()).toEqual([former.ai, former.b]);
    await apply({ name: "Acme", accounts: both });
    expect(await left()).toEqual([former.b]);
    await apply(null);
    expect(await left()).toEqual([]);
  });
});
