import {
  companyAccountSays,
  companyHomeSays,
  companyNotAllowedReason,
  companyServerOrigin,
  notAllowedBy,
} from "@opensteer/core";
import type { HarnessSummary, HostSnapshot } from "../host/client.js";
import { commandAdds, type Command } from "@opensteer/protocol/command-table";
import {
  companyGateReason,
  driverWithinCeiling,
  type CompanyAnswer,
  type CompanyCommand,
  type CompanyJoining,
  type CompanyState,
  type HostApiClient,
  type RunnerHarnessDriver,
} from "@opensteer/protocol";
import { HostClientRequestError } from "../host/client.js";
import { finishOn } from "../host/device-permissions.js";
import { companyRefuses } from "../host/from-company.js";
import { phoneHasApp } from "../integrations/phone-screen.js";
import { mockDeviceMachine } from "./mock-device-machine.js";
import type { MockCompanyScene } from "./scenes.js";

const server = "https://opensteer.acme.example";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const hoursAhead = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const mockCompanyAccountId = "hin_00000000-0000-4000-8000-0000000ac001";
const mockCompanyPluginId = "plg_linear";

type State = CompanyState;
const notAllowed = notAllowedBy({ by: "Acme" });
/** The one limit of the mock company on what agents may do by themselves. */
const upToAuto = "Agents get “Auto” access at most.";
const onlyAccounts = "Only AI accounts from Acme can be used.";

/** The state every scene starts from: joined, healthy, with a little of everything. */
function joined(patch: Partial<State> = {}): State {
  return {
    source: "server",
    server,
    name: "Acme",
    supportUrl: "https://help.acme.example",
    status: "active",
    joined: true,
    locked: false,
    canLeave: true,
    person: { name: "Alex Rivera", email: "alex@acme.example" },
    joinedAt: "2026-11-03T09:12:00.000Z",
    lastAnswerAt: minutesAgo(1),
    freshUntil: hoursAhead(24),
    revision: "r41",
    limits: { says: [upToAuto, onlyAccounts], refused: { accounts: notAllowed } },
    provides: {
      instructions: true,
      skills: ["release-notes", "security-review"],
      accounts: [{ key: "acme-ai", id: mockCompanyAccountId, name: "Acme AI", state: "ready" }],
      plugins: [
        {
          key: "linear",
          id: mockCompanyPluginId,
          name: "Linear",
          required: true,
          state: "installed",
        },
        { key: "jira", name: "Jira", required: false, state: "offered" },
      ],
    },
    problem: null,
    ...patch,
  };
}

const nothing: State["provides"] = { instructions: false, skills: [], accounts: [], plugins: [] };
const noLimits: State["limits"] = { says: [], refused: {} };

/** Every standing the contract has, as a Home says it. */
export function mockCompanyState(scene: MockCompanyScene): State | null {
  switch (scene) {
    case "none":
      return null;
    case "joined":
      return joined();
    case "limited":
      return joined({
        limits: {
          says: [
            upToAuto,
            onlyAccounts,
            "Only plugins from Acme can be used.",
            "Agents from outside Opensteer can’t connect.",
            "Other computers and phones can’t be added.",
          ],
          refused: {
            accounts: notAllowed,
            plugins: notAllowed,
            agents: notAllowed,
            computers: notAllowed,
            phones: notAllowed,
          },
        },
      });
    case "plain":
      return joined({
        supportUrl: null,
        limits: noLimits,
        provides: { ...nothing, instructions: true },
      });
    case "problems":
      return joined({
        problem: companyHomeSays.outdated("Acme"),
        provides: {
          instructions: true,
          skills: ["release-notes"],
          accounts: [
            {
              key: "acme-ai",
              id: mockCompanyAccountId,
              name: "Acme AI",
              state: "error",
              problem: "Acme AI refused its key. Acme’s IT can send a new one.",
            },
            { key: "acme-claude", name: "Acme Claude", state: "waiting" },
            { key: "acme-old", name: "Acme Archive", state: "off" },
          ],
          plugins: [
            {
              key: "linear",
              id: mockCompanyPluginId,
              name: "Linear",
              required: true,
              state: "error",
              problem: "Linear needs a newer Opensteer. Update it in General.",
            },
            {
              key: "crm",
              name: "Customer records",
              required: true,
              state: "waiting",
              problem: "Acme hasn’t sent the secret it signs in with: crm-key.",
            },
            { key: "jira", name: "Jira", required: false, state: "offered" },
          ],
        },
      });
    case "no-key": {
      const state = joined();
      const [account] = state.provides.accounts;
      const problem = "There is no key from Acme for Acme AI.";
      const accounts = [{ ...account!, state: "error" as const, problem }];
      return { ...state, provides: { ...state.provides, accounts } };
    }
    case "waiting":
      return joined({
        status: "waiting",
        problem: companyHomeSays.silent("Acme"),
        lastAnswerAt: minutesAgo(25 * 60),
        freshUntil: minutesAgo(60),
      });
    case "no-rules":
      return joined({
        status: "waiting",
        problem: companyHomeSays.ruleless("Acme"),
        lastAnswerAt: minutesAgo(1),
        revision: null,
        limits: noLimits,
        provides: nothing,
      });
    case "join-again":
      return joined({
        status: "join-again",
        problem: companyHomeSays.forgotten("Acme", 23),
        lastAnswerAt: minutesAgo(90),
        freshUntil: hoursAhead(22.5),
      });
    case "ended":
      return joined({
        status: "ended",
        joined: false,
        canLeave: true,
        problem: companyHomeSays.ended("Acme"),
        freshUntil: null,
        limits: noLimits,
        provides: nothing,
      });
    case "untrusted":
      return joined({
        source: "folder",
        server: null,
        status: "untrusted",
        canLeave: false,
        person: null,
        joinedAt: null,
        lastAnswerAt: null,
        freshUntil: null,
        problem: companyHomeSays.unusable(
          "Someone other than an administrator can change the System folder. Ask this computer's administrator to repair it.",
        ),
        limits: noLimits,
        provides: nothing,
      });
    case "folder":
      return joined({
        source: "folder",
        server: null,
        canLeave: false,
        person: null,
        joinedAt: null,
        lastAnswerAt: null,
        freshUntil: null,
      });
    case "locked":
    case "locked-failed":
      return joined({
        problem: companyHomeSays.unjoined("Acme"),
        status: "not-joined",
        joined: false,
        locked: true,
        canLeave: false,
        person: null,
        joinedAt: null,
        lastAnswerAt: null,
        freshUntil: null,
        revision: null,
        limits: noLimits,
        provides: nothing,
      });
    case "locked-ended":
      return joined({
        status: "ended",
        joined: false,
        locked: true,
        canLeave: false,
        problem: companyHomeSays.stopped("Acme"),
        freshUntil: null,
        limits: noLimits,
        provides: nothing,
      });
    case "locked-joined":
      return joined({ locked: true, canLeave: false });
  }
}

/** What a person can command at the gate. */
const joins: ReadonlySet<string> = new Set(["company.cancel", "company.join"]);

/** Answered also while a locked computer waits for its company. */
const atTheGate: ReadonlySet<PropertyKey> = new Set([
  "auth.config",
  "auth.signOut",
  "company.get",
  "personal.accountLink.get",
]);

const notAnAddress = () =>
  refused(
    "bad_request",
    "company-address",
    "Enter the address of your company's server, such as opensteer.example.com.",
  );

/**
 * The mock Home's company: every standing of the contract, and a join that ends the way its
 * address says (`declined.…`, `refused.…`, `full.…`, `late.…`, `nowhere.…`, or no address at all).
 */
export class MockCompany {
  #state: State | null = null;
  #joining: CompanyJoining | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Each engine as it is without a company, by what `apply` made of it. */
  readonly #engines = new WeakMap<object, RunnerHarnessDriver>();
  readonly #changed: () => void;
  /** This client is not at the Home's own address, where joining has to happen. */
  readonly away: boolean;
  readonly #joinMs: number;
  readonly hasAccount: () => boolean;

  constructor(options: {
    readonly changed: () => void;
    readonly away?: boolean;
    readonly joinMs?: number;
    /** Whether this Home is in an Opensteer account, which joining a locked one needs. */
    readonly hasAccount?: () => boolean;
  }) {
    this.#changed = options.changed;
    this.away = options.away === true;
    this.#joinMs = options.joinMs ?? 4_000;
    this.hasAccount = options.hasAccount ?? (() => true);
  }

  get state(): State | null {
    return this.#state;
  }

  /** A locked computer waiting for its company answers nothing else. */
  get gated(): boolean {
    return this.#state?.locked === true && !this.#state.joined;
  }

  scene(scene: MockCompanyScene, change: Partial<State> = {}): void {
    const problem =
      "You signed in to Acme as sam@acme.example, but to Opensteer as alex@example.com. Use the same person for both.";
    this.#joining = scene === "locked-failed" ? { server, state: "failed", problem } : null;
    const state = mockCompanyState(scene);
    this.set(state && { ...state, ...change });
  }

  set(state: State | null): void {
    this.#state = state;
    this.#changed();
  }

  answer(): CompanyAnswer {
    return {
      company: this.#state,
      joining: this.#joining,
      finishOn: this.away ? "Studio Mac" : null,
    };
  }

  gateError(): HostClientRequestError {
    return new HostClientRequestError({
      code: "conflict",
      status: 409,
      reason: companyGateReason,
      message: this.#state!.problem!,
      retryable: false,
    });
  }

  command(command: CompanyCommand) {
    switch (command.type) {
      case "company.join":
        return { type: command.type, launchUrl: this.#join(command.server) };
      case "company.cancel":
        if (command.onlyFailed && this.#joining?.state !== "failed") return { type: command.type };
        if (this.#timer) clearTimeout(this.#timer);
        this.#joining = null;
        this.#changed();
        return { type: command.type };
      case "company.leave":
        if (!this.#state?.canLeave)
          throw refused("conflict", "company-unavailable", "Only Acme can end this.");
        this.set(null);
        return { type: command.type };
      case "company.check": {
        if (!this.#state)
          throw refused(
            "conflict",
            "company-unavailable",
            "This Opensteer doesn't belong to a company.",
          );
        if (this.#state.status === "waiting" && this.#state.revision)
          this.set(joined({ lastAnswerAt: new Date().toISOString() }));
        else this.set({ ...this.#state, lastAnswerAt: new Date().toISOString() });
        return { type: command.type };
      }
    }
  }

  #join(typed: string): string {
    if (this.away) throw refused("conflict", "company-unavailable", finishOn("Studio Mac"));
    const origin = companyServerOrigin(typed);
    if (!origin) throw notAnAddress();
    const url = new URL(origin);
    if (this.#state?.locked && !this.hasAccount())
      throw refused(
        "conflict",
        "company-unavailable",
        "Sign in to Opensteer with your work account first.",
      );
    if (this.#timer) clearTimeout(this.#timer);
    if (url.hostname.startsWith("nowhere.")) {
      const problem = `${url.host} isn't a company's server. Check the address, then try again.`;
      this.#failed({ server: url.origin, state: "failed", problem });
      throw refused("conflict", "company-unavailable", problem);
    }
    this.#joining = { server: url.origin, state: "waiting", problem: null };
    this.#timer = setTimeout(() => this.#end(url), this.#joinMs);
    return `${url.origin}/join?state=mock`;
  }

  #end(url: URL): void {
    this.#timer = null;
    const problem = {
      declined: "You chose not to join. Nothing changed.",
      refused: "The company's server refused this computer. Ask the company's IT.",
      full: "You have joined with as many computers as your company allows. End one of them there first.",
      late: "The page was open for too long. Start again.",
    }[url.hostname.split(".")[0]!];
    if (problem) return this.#failed({ server: url.origin, state: "failed", problem });
    this.#joining = null;
    this.set(
      joined({
        server: url.origin,
        joinedAt: new Date().toISOString(),
        locked: this.#state?.locked ?? false,
        canLeave: !(this.#state?.locked ?? false),
      }),
    );
  }

  #failed(joining: CompanyJoining): void {
    this.#joining = joining;
    this.#changed();
  }

  /** The Home's API in front of everything else: the company's own, and the gate. */
  wrap(rpc: HostApiClient): HostApiClient {
    return new Proxy(rpc, {
      get: (target, name, receiver) => {
        const method = Reflect.get(target, name, receiver) as (...input: unknown[]) => unknown;
        // A test put its own answer there.
        if (Object.hasOwn(target, name)) return method;
        // Without a company nothing stands in front of the mock Home, not even a turn of a promise.
        if (typeof method !== "function" || !this.#state || atTheGate.has(name)) return method;
        return async (...input: unknown[]) => {
          const command = name === "commands.dispatch" ? (input[0] as Command) : null;
          if (this.gated && !(command && joins.has(command.type))) return refusal(this.gateError());
          const kind = command && commandAdds(command);
          const reason = kind && companyRefuses(this.#state, kind);
          if (reason) return refusal(refused("forbidden", companyNotAllowedReason, reason));
          return method(...input);
        };
      },
    });
  }

  /** The snapshot as this Home sends it: the company's things in it, and its reasons. */
  apply<Snapshot extends HostSnapshot>(snapshot: Snapshot): Snapshot {
    const state = this.#state;
    const own = snapshot.harnesses
      .filter(({ id }) => id !== mockCompanyAccountId)
      .map(({ refused: _, ...profile }): HarnessSummary => profile);
    const model = own.find(({ driverKind }) => driverKind === "codex");
    const gives = state?.provides.accounts.some(({ id }) => id === mockCompanyAccountId) && model;
    const noKey =
      state?.provides.accounts[0]?.state === "error"
        ? companyAccountSays.noKey({ by: state.name })
        : undefined;
    const account: HarnessSummary | null = gives
      ? {
          ...model,
          ...(noKey ? { refused: noKey } : {}),
          id: mockCompanyAccountId,
          name: "Acme AI",
          isDefault: companyRefuses(state, "accounts") !== null,
          sourceId: "openai-compatible",
          stateKind: "isolated",
          company: { required: true },
        }
      : null;
    const models = snapshot.environments
      .flatMap(({ harnessCatalogs }) => harnessCatalogs)
      .flatMap((catalog) =>
        catalog.harnessInstanceId === model?.id && catalog.status === "ready" ? catalog.models : [],
      )
      .slice(0, 2)
      .map(({ unavailableReason: _, withheld: __, ...entry }) => entry);
    // The Home makes what the company gave the person's last choice, once.
    const { history } = snapshot.executionPreferences;
    const others = history.filter(
      ({ harnessInstanceId }) => harnessInstanceId !== mockCompanyAccountId,
    );
    const chosen =
      account && models[0]
        ? history.length > others.length
          ? history
          : [
              {
                environmentId: account.environmentId,
                harnessInstanceId: mockCompanyAccountId,
                modelSelection: {
                  modelId: models[0].modelId,
                  options: {},
                  providerId: models[0].providerId,
                },
              },
              ...others,
            ]
        : others;
    const reason = companyRefuses(state, "accounts");
    const noDevice = companyRefuses(state, "computers");
    const devices = snapshot.machines.map(mockDeviceMachine);
    const main = devices.find(({ kind }) => kind === "home")?.selfRunnerId;
    return {
      ...snapshot,
      // As on a desktop's Home: only a phone whose screen comes through the main computer may stay.
      machines: snapshot.machines.map(({ refused: _, ...machine }, index) => {
        const { kind, ownership, phoneDisplay } = devices[index]!;
        const screen = phoneHasApp(devices[index]!) ? undefined : phoneDisplay?.driver?.runnerId;
        return noDevice && kind !== "home" && ownership === "mine" && (!screen || screen !== main)
          ? { ...machine, refused: noDevice }
          : machine;
      }),
      company: state,
      companyAvailable: true,
      executionPreferences: { ...snapshot.executionPreferences, history: chosen },
      harnesses: [
        ...own.map((profile) => (reason ? { ...profile, refused: reason } : profile)),
        ...(account ? [account] : []),
      ],
      environments: snapshot.environments.map((environment) => {
        const catalogs = environment.harnessCatalogs.filter(
          ({ harnessInstanceId }) => harnessInstanceId !== mockCompanyAccountId,
        );
        const like = catalogs.find(({ harnessInstanceId }) => harnessInstanceId === model?.id);
        return {
          ...environment,
          harnessDrivers: environment.harnessDrivers.map((driver) => {
            const whole = this.#engines.get(driver) ?? (driver as RunnerHarnessDriver);
            const within = driverWithinCeiling(
              whole,
              state && {
                access: state.limits.says.includes(upToAuto) ? "auto" : null,
                by: state.name,
              },
            );
            if (within !== whole) this.#engines.set(within, whole);
            return within;
          }),
          harnessCatalogs: [
            ...catalogs.map((catalog) =>
              catalog.status !== "ready"
                ? catalog
                : {
                    ...catalog,
                    models: catalog.models.map((entry) => {
                      if (reason)
                        return { ...entry, unavailableReason: reason, withheld: true as const };
                      const { unavailableReason: _, withheld, ...rest } = entry;
                      return withheld ? rest : entry;
                    }),
                  },
            ),
            ...(account && like?.status === "ready" && environment.id === model?.environmentId
              ? [
                  {
                    ...like,
                    harnessInstanceId: mockCompanyAccountId as typeof like.harnessInstanceId,
                    connections: [],
                    ...(noKey
                      ? {
                          status: "authentication-required" as const,
                          detail: noKey,
                          models: [],
                        }
                      : { models }),
                  },
                ]
              : []),
          ],
        };
      }),
    } as Snapshot;
  }
}

function refused(code: string, reason: string, message: string): HostClientRequestError {
  return new HostClientRequestError({
    code: code as "conflict",
    status: code === "forbidden" ? 403 : code === "bad_request" ? 400 : 409,
    reason,
    message,
    retryable: false,
  });
}

/** A refusal as the wire carries it, with the Home's own sentence. */
function refusal({ code, message, reason }: HostClientRequestError) {
  return { ok: false as const, error: { code, message, reason, retryable: false } };
}
