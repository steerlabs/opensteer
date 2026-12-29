import { companyHomeSays } from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyClientFailure } from "../connections/operation-error.js";
import { presentActionFailure, refusalStands } from "../feedback/client-issue.js";
import { deviceScreenRow } from "../computers/devices-screen.js";
import { agentDock } from "../host/agent-view.js";
import {
  aiAccountsSummary,
  aiEngineAccountRow,
  aiEngineActions,
  engineGroups,
} from "../host/ai-accounts.js";
import { HostClientRequestError } from "../host/client.js";
import { blockedChoiceReason, newTaskExecution } from "../host/composer-execution.js";
import { blockedPlacementRecovery } from "../host/execution-menu.js";
import { connectedAgentRoster } from "../host/connected-agent-roster.js";
import { connectedAgentsView } from "../host/connected-agent-view.js";
import { companyRefuses } from "../host/from-company.js";
import { startAccountSignIn } from "../host/harness-authentication.js";
import { setupAiRows } from "../host/setup-ai.js";
import { threadPlacementOptions } from "../host/thread-placement.js";
import {
  MockHostClient,
  mockCompanyScenes,
  mockCompanyState,
  mockConnectedAgents,
} from "../mock/index.js";
import {
  CompanyBrowserBlocked,
  CompanyJoin,
  companyGateView,
  companyJoinFacts,
  companyLine,
  companyPageView,
  readCompany,
} from "./index.js";

const now = new Date("2026-12-23T10:00:00");
beforeEach(() => void vi.useFakeTimers({ now, toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => void vi.useRealTimers());

describe("what the screens say", () => {
  it("gives the Home's own reason first, in every state that has one", () => {
    for (const scene of mockCompanyScenes) {
      const state = mockCompanyState(scene);
      if (!state) continue;
      const page = companyPageView(state, now);
      if (state.problem) expect(page.detail).toContain(state.problem);
      for (const item of [...state.provides.accounts, ...state.provides.plugins])
        if (item.problem)
          expect(page.gives.map(({ detail }) => detail).join()).toContain(item.problem);
    }
  });

  it("marks as on only what is on: a plugin only offered and an account turned off are not", () => {
    const marks = (scene: "joined" | "problems") =>
      companyPageView(mockCompanyState(scene)!, now).gives.flatMap(({ mark }) => mark ?? []);
    const tones = marks("problems").map(({ label, tone }) => [label, tone]);
    expect(Object.fromEntries(tones)).toMatchObject({ Available: "off", Off: "off" });
    expect(marks("joined")[0]).toEqual({ label: "Ready", tone: "ok" });
  });

  it("offers Leave only when the Home does, and says who can end it otherwise", () => {
    expect(companyPageView(mockCompanyState("joined")!, now)).toMatchObject({
      headings: {
        gives: "What Acme gives you",
        limits: "What Acme limits",
        sees: "What Acme sees",
      },
      leave: { title: "Leave Acme", confirm: { title: "Leave Acme?", press: "Leave" } },
      keeps: null,
    });
    // Nothing is lost any more, so nothing is asked.
    expect(companyPageView(mockCompanyState("ended")!, now).leave).toMatchObject({
      title: "Forget Acme",
      confirm: null,
    });
    expect(companyPageView(mockCompanyState("locked-joined")!, now)).toMatchObject({
      leave: null,
      keeps: "This computer belongs to Acme, so only Acme can end this.",
    });
  });

  it("speaks beside a message box only while work waits or a new join is needed", () => {
    const speaking = mockCompanyScenes.filter((scene) => companyLine(mockCompanyState(scene)));
    expect(speaking).toEqual(["waiting", "no-rules", "join-again", "untrusted"]);
  });

  it("shows a word only a newer Home knows neutrally, with the Home's own sentence", () => {
    const { provides, ...state } = mockCompanyState("joined")!;
    const problem = "Acme paused this computer until Monday.";
    const [account] = provides.accounts;
    const newer = {
      ...state,
      status: "paused",
      problem,
      provides: { ...provides, accounts: [{ ...account!, state: "trial", problem: "Ends soon." }] },
    };
    const page = companyPageView(newer, now);
    expect(page).toMatchObject({ mark: { label: "Joined", tone: "off" }, inForce: true });
    expect(page.detail).toContain(problem);
    expect(page.gives).toContainEqual(
      expect.objectContaining({ detail: "AI account · Ends soon.", mark: null, name: "Acme AI" }),
    );
    expect(companyLine(newer)).toEqual({ title: "Acme", detail: problem, action: "check" });
    // A name every object has is no word of ours either.
    expect(companyPageView({ ...newer, status: "constructor" }, now).mark.label).toBe("Joined");
    // Out of the company, it says so and leads back in.
    const out = { ...newer, joined: false };
    expect(companyPageView(out, now)).toMatchObject({
      mark: { label: "Not joined" },
      inForce: false,
      action: "join",
    });
    expect(companyLine(out)).toBeNull();
    expect(companyGateView(out, null)).toMatchObject({ detail: problem, key: "paused" });
  });

  it("says each limit the Home sent and nothing else", () => {
    const limits = (scene: "plain" | "limited") =>
      companyPageView(mockCompanyState(scene)!, now).limits;
    expect(limits("plain")).toEqual(["Nothing is limited."]);
    // Whatever a newer Home limits is said too: the sentence is all there is to it.
    const says = ["Work stops at six."];
    const newer = { ...mockCompanyState("plain")!, limits: { says, refused: {} } };
    expect(companyPageView(newer, now).limits).toEqual(says);
    expect(limits("limited")).toEqual(mockCompanyState("limited")!.limits.says);
  });

  it("says that the company may see what goes through it, wherever it says what it hears", () => {
    const seen =
      /stored in your Opensteer\. Acme may see what goes through its AI accounts and plugins/u;
    const told =
      /Acme is told your computer’s name, which versions you use and what isn’t working/u;
    const joining = companyJoinFacts("Acme").map(({ text }) => text);
    expect(joining.join(" ")).toMatch(seen);
    expect(joining.join(" ")).toMatch(told);
    for (const scene of mockCompanyScenes) {
      const state = mockCompanyState(scene);
      if (!state) continue;
      const { sees } = companyPageView(state, now);
      // Rules IT put on the computer can give AI accounts too, and have no server to tell.
      expect(sees[0]).toMatch(seen);
      expect(sees.slice(1)).toEqual(state.source === "server" ? [expect.stringMatching(told)] : []);
      expect(JSON.stringify([joining, sees])).not.toMatch(/never|only|this computer/u);
    }
  });

  it("has a way on for every gate the Home can put up", () => {
    expect(companyGateView(mockCompanyState("locked"), null).join?.label).toBe("Join Acme");
    expect(companyGateView(mockCompanyState("locked-ended"), null).join?.label).toBe("Join again");
    expect(companyGateView(null, null).join).toBeNull();
  });

  it("offers no way on while the rules can't be used, and says the Home's own sentence", () => {
    const problem = companyHomeSays.unusable("settings.json is not valid JSON.");
    const broken = { ...mockCompanyState("locked")!, status: "untrusted", problem };
    for (const [finishOn, where] of [
      [null, "this computer"],
      ["Studio Mac", "Studio Mac"],
    ] as const)
      expect(companyGateView(broken, finishOn)).toMatchObject({
        title: `Opensteer is stopped on ${where}`,
        detail: problem,
        facts: null,
        join: null,
      });
  });

  it("names the computer that waits to whoever isn't at it, and offers no join there", () => {
    for (const scene of ["locked", "locked-ended"] as const) {
      const view = companyGateView(mockCompanyState(scene), "Studio Mac");
      expect(view.join).toBeNull();
      expect(view.detail).toContain("Join in Opensteer on Studio Mac.");
    }
  });
});

function joining(company: { away?: boolean } = {}) {
  const host = new MockHostClient({ company: { ...company, joinMs: 3_000 }, latencyMs: 0 });
  const browser = { launch: vi.fn(), close: vi.fn() };
  return { host, browser, join: new CompanyJoin(host, () => browser) };
}

describe("joining", () => {
  it("waits for the Home after opening the browser, and ends joined", async () => {
    const { browser, join } = joining();
    await join.start("opensteer.acme.example");
    expect(browser.launch).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/opensteer\.acme\.example\/join/u),
    );
    expect(join.getSnapshot().kind).toBe("browser");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(join.getSnapshot()).toEqual({ kind: "joined" });
  });

  it("comes back to a locked computer that still isn't joined with the reason, said once", async () => {
    const { host, join } = joining();
    host.mockCompany("locked");
    await join.start("https://full.acme.example");
    await vi.advanceTimersByTimeAsync(5_000);
    const { company } = await readCompany(host);
    const error = expect.stringMatching(/^You have joined with as many computers/u);
    expect(join.getSnapshot()).toMatchObject({ kind: "asking", error });
    expect(companyGateView(company, null).detail).toBe(companyHomeSays.unjoined("Acme"));
  });

  it("never takes a company that still asks to be joined again for a finished join", async () => {
    const { host, join } = joining();
    host.mockCompany("join-again");
    await join.start("opensteer.acme.example");
    // As after a restart: the Home forgot the attempt.
    host.mockCompany("join-again");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(join.getSnapshot()).toMatchObject({ kind: "asking", error: expect.any(String) });
  });

  it("goes on with a join from before a reload, and brings nothing up twice", async () => {
    const { host, join: before } = joining();
    await before.start("declined.acme.example");
    before.dispose();
    const after = () => new CompanyJoin(host, () => ({ launch: () => {} }));
    const screen = after();
    await screen.resume();
    expect(screen.getSnapshot()).toMatchObject({ kind: "browser", launchUrl: null });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(screen.getSnapshot()).toMatchObject({
      kind: "asking",
      error: "You chose not to join. Nothing changed.",
    });
    // Read: once that screen is gone the Home forgets it, and the next one starts afresh.
    screen.dispose();
    await vi.advanceTimersByTimeAsync(0);
    const later = after();
    await later.resume();
    expect(later.getSnapshot()).toEqual({ kind: "asking", error: null });
  });

  it("ends the attempt at the Home on Cancel, so a page still open joins nothing", async () => {
    const { host, join } = joining();
    await join.start("opensteer.acme.example");
    await vi.advanceTimersByTimeAsync(2_100);
    join.cancel();
    expect(join.getSnapshot()).toEqual({ kind: "asking", error: null });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await readCompany(host)).toMatchObject({ company: null, joining: null });
    // The next attempt waits for that, and is not ended with it.
    await join.start("opensteer.acme.example");
    join.cancel();
    const again = join.start("opensteer.acme.example");
    await vi.advanceTimersByTimeAsync(0);
    await again;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(join.getSnapshot()).toMatchObject({ kind: "joined" });
  });

  it("says joined when it ended well just before Cancel", async () => {
    const { host, join } = joining();
    await join.start("opensteer.acme.example");
    // Joined at the Home, and not asked about here yet.
    host.mockCompany("joined");
    join.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(join.getSnapshot()).toEqual({ kind: "joined" });
    expect(host.getSnapshot().company).toMatchObject({ status: "active" });
  });

  it("says that Cancel did not reach the Home", async () => {
    const { host } = joining();
    const rpc = {
      "commands.dispatch": async (input: { readonly type: string }) => {
        if (input.type === "company.cancel") throw new TypeError("Failed to fetch");
        return host.rpc["commands.dispatch"](input as never);
      },
      "company.get": host.rpc["company.get"],
    } as unknown as typeof host.rpc;
    const join = new CompanyJoin({ rpc }, () => ({ launch: () => {} }));
    await join.start("opensteer.acme.example");
    join.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(join.getSnapshot()).toMatchObject({ kind: "asking", error: expect.any(String) });
  });

  it("puts a failed join away with the screen, but not what somebody began since", async () => {
    const { host, join } = joining();
    await join.start("declined.acme.example");
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await readCompany(host)).joining).toMatchObject({ state: "failed" });
    join.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect((await readCompany(host)).joining).toBeNull();

    // At another computer the person has started again while this still shows the reason.
    await join.start("declined.acme.example");
    await vi.advanceTimersByTimeAsync(5_000);
    const elsewhere = new CompanyJoin(host, () => ({ launch: () => {} }));
    await elsewhere.start("opensteer.acme.example");
    join.dispose();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(elsewhere.getSnapshot()).toMatchObject({ kind: "joined" });
  });

  it("leaves no attempt behind that no browser shows", async () => {
    const { host } = joining();
    const blocked = () => {
      throw new CompanyBrowserBlocked("Allow this page to open windows, then try again.");
    };
    const join = new CompanyJoin(host, () => ({ launch: blocked }));
    await join.start("opensteer.acme.example");
    expect(join.getSnapshot()).toMatchObject({ error: expect.stringMatching(/^Allow this page/u) });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await readCompany(host)).toMatchObject({ company: null, joining: null });
  });

  it.each(["declined", "refused", "full", "late"])(
    "comes back with the Home's sentence when it was %s",
    async (how) => {
      const { host, join } = joining();
      await join.start(`${how}.acme.example`);
      await vi.advanceTimersByTimeAsync(5_000);
      const step = join.getSnapshot();
      expect(step).toMatchObject({ kind: "asking", error: expect.stringMatching(/\.$/u) });
      expect(host.getSnapshot().company).toBeNull();
    },
  );

  it("says the Home's refusal in place, and closes the page it had taken", async () => {
    const { browser, join } = joining({ away: true });
    await join.start("opensteer.acme.example");
    expect(join.getSnapshot()).toEqual({ kind: "asking", error: "Finish this on Studio Mac." });
    expect(browser.launch).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalled();
  });

  it("stops asking once cancelled", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    const get = vi.fn(host.rpc["company.get"]);
    const rpc = { "commands.dispatch": host.rpc["commands.dispatch"], "company.get": get };
    const join = new CompanyJoin({ rpc: rpc as unknown as typeof host.rpc }, () => ({
      launch: () => {},
    }));
    await join.start("opensteer.acme.example");
    join.cancel();
    await vi.advanceTimersByTimeAsync(0);
    get.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(get).not.toHaveBeenCalled();
    expect(join.getSnapshot()).toEqual({ kind: "asking", error: null });
  });
});

describe("a computer that waits for its company", () => {
  it("closes an open connection in the middle of work, and answers nothing else", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    host.connection.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(host.connection.getSnapshot().phase).toBe("ready");

    host.mockCompany("locked");
    await vi.advanceTimersByTimeAsync(500);
    expect(host.connection.getSnapshot()).toMatchObject({
      phase: "blocked",
      issue: { code: "company" },
    });
    await expect(host.rpc["sessions.list"]({})).resolves.toMatchObject({
      ok: false,
      error: { reason: "company-gate" },
    });
  });
});

describe("a new task on what can't run any more", () => {
  const start = async (scene: "joined" | "limited" | "no-key", own = false) => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    if (own) {
      const { environments, harnesses } = host.getSnapshot();
      const mine = threadPlacementOptions(environments, harnesses).find(
        ({ driverKind, environmentKind }) => driverKind === "claude" && environmentKind === "main",
      )!;
      const { modelId, providerId } = mine.models[0]!;
      host.mockCompany("joined");
      await host.rememberExecution({
        selection: {
          environmentId: mine.environmentId,
          harnessInstanceId: mine.harnessInstanceId,
          modelSelection: { modelId, options: {}, providerId },
        } as never,
      });
    }
    host.mockCompany(scene);
    const home = host.getSnapshot();
    host.dispose();
    const execution = newTaskExecution(home, undefined);
    return { ...execution, blockedReason: blockedChoiceReason(execution), home };
  };

  it("says the Home's reason, and offers no sign-in for what the company signs in", async () => {
    const { blockedPlacement, blockedReason, home, selection } = await start("no-key");
    expect(selection).toBeNull();
    expect(blockedReason).toBe("Acme AI: There is no key from Acme for this AI account.");
    expect(blockedPlacementRecovery(blockedPlacement)).toMatchObject({ kind: "info", label: null });
    const { environments, harnesses } = home;
    const main = environments.find(({ kind }) => kind === "main")!;
    const company = harnesses.filter(({ company }) => company);
    expect(aiAccountsSummary(main, company)).toMatchObject({ attention: false });
  });

  it("says what the company rules out, and that another AI can start it", async () => {
    const { blockedReason, selection } = await start("limited", true);
    expect(selection).toBeNull();
    expect(blockedReason).toMatch(/: Not allowed by Acme\. Choose another AI to start\.$/u);
  });

  it("says nothing while the chosen one runs", async () => {
    expect(await start("joined")).toMatchObject({
      blockedReason: null,
      selectedPlacement: { accountName: "Acme AI" },
    });
  });
});

describe("a person's own account the company rules out", () => {
  const offered = async (change?: "signed-out" | "off") => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    host.mockCompany("limited");
    const { environments, harnesses } = host.getSnapshot();
    host.dispose();
    const own = harnesses.find(({ driverKind }) => driverKind === "codex")!;
    const environment = environments.find(({ id }) => id === own.environmentId)!;
    const found = environment.harnessCatalogs.find((entry) => entry.harnessInstanceId === own.id)!;
    const catalog =
      change === "signed-out"
        ? ({ ...found, status: "authentication-required", detail: "Sign in." } as typeof found)
        : found;
    const profile = { ...own, enabled: change !== "off", isDefault: false };
    const asked = { catalog, environment, profile };
    const { menu, primary } = aiEngineActions({ ...asked, setupOpenable: true });
    const row = aiEngineAccountRow({
      ...asked,
      engineName: "Codex",
      source: null,
      unavailableReason: null,
    });
    return {
      line: row.line,
      menu: menu.map(({ id }) => id),
      primary,
      summary: aiAccountsSummary(environment, [profile]).label,
      tone: row.status?.tone,
    };
  };

  it("offers its name and taking it away, and nothing the Home refuses or that can't help", async () => {
    expect(await offered()).toEqual({
      line: "Not allowed by Acme.",
      menu: ["sign-out", "rename", "remove"],
      primary: null,
      summary: "No accounts connected",
      tone: "quiet",
    });
  });

  it("asks for no sign-in where it is signed out, and offers no Turn on where it is off", async () => {
    for (const change of ["signed-out", "off"] as const) {
      const { line, menu, primary } = await offered(change);
      expect({ line, primary }).toEqual({ line: "Not allowed by Acme.", primary: null });
      expect(menu).toEqual(expect.arrayContaining(["rename", "remove"]));
      expect(menu.filter((id) => !["sign-out", "rename", "remove"].includes(id))).toEqual([]);
    }
  });
});

describe("a refusal that would be the same again", () => {
  it("is known from the Home's code and `retryable`, never from its words", () => {
    const failure = (reason: string, retryable: boolean) =>
      classifyClientFailure(
        new HostClientRequestError({
          code: "forbidden",
          message: "Not allowed by Acme.",
          reason,
          retryable,
          status: 403,
        }),
      );
    expect(refusalStands(failure("company-not-allowed", false))).toBe(true);
    expect(refusalStands(failure("company-not-allowed", true))).toBe(false);
    expect(refusalStands(failure("forbidden", false))).toBe(false);
  });

  it("ends adding an AI account with nothing to try again", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    host.mockCompany("limited");
    const { environmentId, sourceId } = host
      .getSnapshot()
      .harnesses.find(({ driverKind }) => driverKind === "codex")!;
    const flow = startAccountSignIn({
      client: host,
      errorMessage: (cause) => presentActionFailure(cause, "sign in"),
      target: {
        kind: "create",
        request: {
          driverKind: "codex",
          environmentId,
          idempotencyKey: "one-more",
          name: "Mine",
          sourceId,
          stateKind: "isolated",
          type: "harness.create",
        },
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(flow.getState()).toEqual({
      kind: "failed",
      message: "Not allowed by Acme.",
      stands: true,
    });
    host.dispose();
  });

  it("offers nothing to do for an account the Home rules out, whatever its state", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    const { environments, harnesses } = host.getSnapshot();
    const own = harnesses.find(({ driverKind }) => driverKind === "claude")!;
    const home = environments.find(({ id }) => id === own.environmentId)!;
    const reason = "Not allowed by Acme.";
    const answer = home.harnessCatalogs.find(
      ({ harnessInstanceId }) => harnessInstanceId === own.id,
    )!;
    const asks = {
      ...answer,
      detail: "Sign in to use it",
      models: [],
      setupMethods: [{ kind: "device-code", label: "Sign in", methodId: "claude-subscription" }],
      status: "authentication-required",
    };
    const states = {
      "signed in": {},
      "signed out": { catalog: asks },
      "sign-in expired": { profile: { reportedSignedOut: true } },
      "turned off": { profile: { enabled: false } },
      "out of reach": { catalog: { ...asks, status: "unavailable" } },
      broken: { catalog: { ...asks, status: "error" } },
      "getting ready": { catalog: { ...asks, setupMethods: [], status: "preparing" } },
      "never asked": { catalog: null },
      "without its engine": { environment: { harnessDrivers: [] } },
      "on a computer that is away": { environment: { connected: false } },
    } as Record<string, { catalog?: object | null; environment?: object; profile?: object }>;
    for (const [state, { catalog = answer, environment = {}, profile = {} }] of Object.entries(
      states,
    )) {
      const theirs = { ...own, ...profile, refused: reason } as typeof own;
      const at = {
        ...home,
        harnessCatalogs: catalog ? [catalog] : [],
        ...environment,
      } as typeof home;
      const [placement] = threadPlacementOptions([at], [theirs]);
      expect(blockedPlacementRecovery(placement), state).toMatchObject({
        detail: reason,
        kind: "info",
        label: null,
      });
      const shown = {
        catalog: (catalog ?? undefined) as typeof answer | undefined,
        profile: theirs,
      };
      expect(
        aiEngineAccountRow({
          ...shown,
          engineName: "Claude",
          environment: at,
          source: null,
          unavailableReason: null,
        }),
        state,
      ).toMatchObject({ line: reason, status: { label: reason, tone: "quiet" } });
      expect(
        aiEngineActions({ ...shown, environment: at, setupOpenable: true }).primary,
        state,
      ).toBeNull();
    }
    host.dispose();
  });

  it("offers no Try again in the model picker for what the Home itself rules out", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    const claude = () => {
      const { environments, harnesses } = host.getSnapshot();
      return threadPlacementOptions(environments, harnesses).find(
        ({ driverKind }) => driverKind === "claude",
      )!;
    };
    host.mockCompany("limited");
    expect(blockedPlacementRecovery(claude())).toMatchObject({
      detail: "Not allowed by Acme.",
      kind: "info",
      label: null,
    });
    // The same words without the Home's mark could be anybody's: they leave the step on offer.
    expect(blockedPlacementRecovery({ ...claude(), withheld: false })).toMatchObject({
      kind: "refresh",
      label: "Try again",
    });
    host.dispose();
  });
});

describe("what stays of the person's own where the company takes none", () => {
  const limited = mockCompanyState("limited");
  const refused = "Not allowed by Acme.";

  it("offers no way to add an AI account, in Settings or in setup", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    const { environments } = host.getSnapshot();
    host.dispose();
    const main = environments.find(({ kind }) => kind === "main")!;
    const addable = (reason: string | null) =>
      engineGroups(main, [], reason).filter((engine) => engine.addable).length;
    expect(addable(null)).toBeGreaterThan(0);
    expect(addable(companyRefuses(limited, "accounts"))).toBe(0);
    const plans = (reason: string | null) => {
      const { more, rows } = setupAiRows([], environments, { refused: reason });
      return [...rows, ...more].length;
    };
    expect(plans(null)).toBeGreaterThan(0);
    expect(plans(refused)).toBe(0);
  });

  it("gives the reason for a connected agent wherever it stands, and no Resume", () => {
    const { connections } = mockConnectedAgents("seeded", now);
    const names = { profiles: [] };
    const held = connections.map((each) => ({ ...each, latestOperation: null, refused }));
    const view = connectedAgentsView(held, names, new Set(), now);
    expect(view.connected.length).toBeGreaterThan(2);
    expect(new Set(view.connected.map(({ line }) => line))).toEqual(new Set([refused]));
    // One that ended says how, as before.
    expect(view.disconnected.map(({ line }) => line)).not.toContain(refused);
    const lines = connectedAgentRoster({ connections: held, now: [], clock: now });
    expect(new Set(lines.map(({ headline }) => headline))).toEqual(new Set([refused]));

    const stopped = { ...connections[0]!, stoppedAt: now.toISOString() };
    const foot = (connection: Parameters<typeof agentDock>[0]["connection"]) => {
      const { control, status } = agentDock({
        asks: [],
        connection,
        latest: null,
        live: null,
        phase: "active",
      });
      return [status.text, control?.kind ?? null];
    };
    expect(foot(stopped)).toEqual([expect.stringContaining("You stopped "), "resume"]);
    expect(foot({ ...stopped, refused })).toEqual([refused, null]);
    expect(foot({ ...stopped, refused, stoppedAt: null })).toEqual([refused, "stop"]);
  });

  it("gives the Home's reason for a device, before how the device itself is", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    host.mockCompany("limited");
    const { machines } = host.getSnapshot();
    host.dispose();
    const says = (change: Partial<(typeof machines)[number]>) => {
      const { status, tone } = deviceScreenRow(
        { ...machines.find(({ refused }) => refused)!, ...change },
        { now, thisDevice: false },
      );
      return [status, tone];
    };
    for (const change of [
      { status: "online" },
      { status: "needs-update" },
      { status: "offline", asleepSince: now.toISOString() },
      { agentsStoppedSince: now.toISOString() },
      { signInRequired: true },
    ] as const)
      expect(says(change)).toEqual([refused, "offline"]);
    expect(machines.find(({ kind }) => kind === "home")!.refused).toBeUndefined();
  });
});
