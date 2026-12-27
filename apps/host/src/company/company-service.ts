import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  companySecretsProblem,
  companyServerOrigin,
  OpensteerError,
  parseCompanyRules,
  type CompanyBundle,
  type CompanyRules,
  type HostInstanceId,
  foldEmail,
  isLoopbackHostname,
} from "@opensteer/core";
import type { AesGcmSecretVault } from "@opensteer/access";
import {
  companyHold,
  companyInForce,
  wholeCompanyOf,
  readCompanyConnection,
  writeCompanyConnection,
  type Company,
  type CompanyConnectionChange,
  type CompanyRow,
  type CompanyInForce,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  companyGateReason,
  type CompanyAnswer,
  type CompanyCommand,
  type CompanyCommandResult,
  type CompanyJoining,
  type CompanyState,
  type HostApiServerContext,
} from "@opensteer/protocol";
import { systemClock } from "@opensteer/shared/clock";
import {
  ofAdministrators,
  type SystemFolder,
  type SystemFolderContent,
} from "@opensteer/shared/systemFolder";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import type { IntegrationAuthAttemptId } from "@opensteer/integration-core/ports";
import type { Kysely } from "kysely";
import {
  integrationAuthAttemptLifetimeMilliseconds,
  type IntegrationAuthAttemptLifecycle,
} from "../access/integration-auth-attempt-service.js";
import type { PersonActor } from "../commands/actor.js";
import { systemLeaseClock, type LeaseKeeperClock } from "../main-computer/lease-keeper.js";
import { DeadlineDrain, type BackoffNoLaterThan } from "@opensteer/shared/deadlineDrain";
import { limitsInWords, refusedByCompany } from "./company-limits.js";
import {
  beingReplaced,
  companyGateClosed,
  companyHolds,
  companyName,
  isJoined,
  meaningOf,
  type CompanyFolderMeaning,
} from "./company-standing.js";
import {
  companyState,
  unknownWords,
  type CompanyAccountReport,
  type CompanyPluginReport,
} from "./company-state.js";
import {
  companyKeyHash,
  companyPlatform,
  makeCompanyKey,
  type CompanyCheckIn,
  type CompanyJoined,
  type CompanyNews,
  type CompanyWire,
} from "./company-wire.js";

export const companyCallbackPath = "/v1/company/callback";
/** The page a person's browser ends on. */
export interface CompanyJoinPage {
  readonly joined: boolean;
  readonly title: string;
  readonly detail: string;
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
/** Clocks are set right by a little all the time. */
const clockSlack = 2 * minute;

type Change = { -readonly [K in keyof CompanyConnectionChange]: CompanyConnectionChange[K] };
/** A row that says nothing of any company, but where it comes from. */
const nothing = {
  server: null,
  name: null,
  supportUrl: null,
  locked: false,
  person: null,
  instance: null,
  keySealed: null,
  nextKeySealed: null,
  rules: null,
  secretsVersion: null,
  secretsSealed: null,
  freshUntil: null,
  lastAnswer: null,
  lastAnswerAt: null,
  joinedAt: null,
  leftAt: null,
} satisfies Change;
const noSecrets: ReadonlyMap<string, string> = new Map();
/** Somebody else than the person whose Account this Home is in would join under a lock. */
class AnotherAccount extends Error {}

/** A moment on both clocks. */
interface Moment {
  readonly wall: number;
  readonly monotonic: number;
}

/** A person's way to a company's server and back. */
interface Attempt {
  /** Null when no browser was opened for it. */
  readonly id: string | null;
  readonly server: string;
  /** Its page counts until then, by the clock no one can set. */
  readonly until: number;
  /** Why it came to nothing. */
  readonly problem: string | null;
}

interface CompanyServiceOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly folder: Pick<SystemFolder, "read">;
  readonly wire: CompanyWire;
  readonly vault: Pick<AesGcmSecretVault, "open" | "seal">;
  readonly attempts: Pick<
    IntegrationAuthAttemptLifecycle,
    "begin" | "cancelAll" | "claim" | "complete" | "fail"
  >;
  readonly hostInstanceId: HostInstanceId;
  /** Where the person's own browser reaches this Home. */
  readonly publicOrigin: string;
  readonly version: string;
  readonly computerName: () => Promise<string>;
  /** The Opensteer Account this Home is in. */
  readonly account: {
    /** Its verified email. In a transaction the Home stays in it until the end of that. */
    readonly email: (transaction?: Kysely<DatabaseSchema>) => Promise<string | null>;
    /** Asks the Account for it. */
    readonly refresh: () => Promise<void>;
  };
  /**
   * Whether this Home may speak for the computer: `no` once it moved, while it moves, and until a
   * move to it is confirmed; `held` while its own lease is out.
   */
  readonly mainComputer: () => Promise<"yes" | "held" | "no">;
  /** Counts what may change the Home, so that a seal waits for it; undefined while sealed. */
  readonly admit: () => (() => void) | undefined;
  /** The state reads differently now, so the apps read it again. */
  readonly changed: () => void;
  /** What the company held goes on. */
  readonly workMayStart: () => void;
  readonly onError: (error: unknown) => void;
  readonly clock?: LeaseKeeperClock;
  readonly random?: () => number;
}

/**
 * The company this Home works for: joining it, asking its server for news, the rules IT put on
 * this computer, what holds new work, and the end of it.
 *
 * One thing at a time (`#exclusive`). What is in force, held and gated follows from the row and
 * the folder alone (`company-standing.ts`) and is worked out with every write, so a Home killed at
 * any point starts again from a whole one. A Home without a company looks at the System folder's
 * place once a minute, as the others do, and nothing else here runs.
 */
export class CompanyService {
  readonly #options: CompanyServiceOptions;
  readonly #company: Company;
  /** This Home is on the person's own computer. */
  readonly #loopback: boolean;
  readonly #clock: LeaseKeeperClock;
  readonly #drain: DeadlineDrain;
  #work: Promise<unknown> = Promise.resolve();
  #running = false;
  /** Each gives back a key this Home has no use for any more, once it may (`#speak`). */
  #owed: (() => void)[] = [];

  #row: CompanyRow | undefined;
  #folder: CompanyFolderMeaning = { kind: "none" };
  #content: SystemFolderContent | undefined;
  /** `load` has just looked at the folder, so the first pass need not. */
  #looked = false;
  /** When a folder that is not there any more counts as gone, by the clock no one can set. */
  #goneAt: number | null = null;
  /** The key and the secrets of the row, opened. A key sealed for another Home's stays closed. */
  #key: string | null = null;
  #secrets = noSecrets;
  /** The rules of the row. Their text is only in the database. */
  #rules: CompanyRules | null = null;
  /** When the last good answer ends by the clock no one can set. The row has the other one. */
  #deadline = Number.POSITIVE_INFINITY;
  /** The newest rules, while they cannot be used. Forgotten at a start: a newer app may use them. */
  #refused: { readonly revision: string | null; readonly problem: string } | null = null;
  /** The server gave no answer the last time it was asked. */
  #unheard = false;
  /** The person's last attempt to join, until it ends well or is put away. */
  #attempt: Attempt | null = null;
  /** Null until a pass over what is in force now has ended. */
  #accounts: readonly CompanyAccountReport[] | null = null;
  #plugins: readonly CompanyPluginReport[] | null = null;
  /** What was last told: the apps, the gate, the work that waits. */
  #told = { state: "null", closed: false, held: false };
  readonly #gateListeners = new Set<() => void>();

  constructor(options: CompanyServiceOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemLeaseClock;
    this.#loopback = isLoopbackHostname(new URL(options.publicOrigin).hostname);
    this.#company = wholeCompanyOf(options.database);
    this.#company.subscribe(() => {
      this.#accounts = null;
      this.#plugins = null;
    });
    this.#drain = new DeadlineDrain({
      clock: { ...systemClock, now: () => this.#clock.wall() },
      onError: options.onError,
      drain: () => this.#exclusive(() => this.#pass()),
    });
  }

  /**
   * Before anything can start work or answer: puts in force what the row (`kept`: there is one)
   * and the folder say. It asks no server.
   */
  async load(kept: boolean): Promise<void> {
    await this.#exclusive(async () => {
      const over = kept ? await this.#open() : {};
      const change = await this.#look();
      // Nothing was in force before. Without a row and a folder that is all there is to say.
      this.#company.set(null);
      if (this.#row || change)
        await this.#writeFolder(change === null ? null : { ...over, ...change });
      this.#looked = true;
    });
  }

  /** From here on it asks the company's server, now, and looks at the folder too every minute. */
  start(): void {
    this.#running = true;
    this.#wake();
  }

  async close(): Promise<void> {
    this.#running = false;
    this.#options.wire.close();
    await this.#drain.close();
    await this.#work;
  }

  /** The passes under way have ended. */
  async settled(): Promise<void> {
    await this.#drain.settled();
  }

  /** This Home waits for its company, and answers nobody but to join it (`company-gate.ts`). */
  get closed(): boolean {
    return this.#company.current?.closed ?? false;
  }
  /** What it says to everybody else then. */
  refusal(): OpensteerError {
    return new OpensteerError({
      code: "conflict",
      reason: companyGateReason,
      message: this.#row?.heldBecause ?? "This computer belongs to a company. Join it first.",
    });
  }
  /** The gate closed: what is open is closed too. */
  onGateClosed(listener: () => void): () => void {
    this.#gateListeners.add(listener);
    return () => this.#gateListeners.delete(listener);
  }

  /** Null without a company and without a lock. */
  state(): CompanyState | null {
    if (!this.#row || this.#row.leftAt) return null;
    const { policy } = this.#company;
    return companyState({
      row: this.#row,
      folder: this.#folder,
      closed: this.closed,
      now: this.#wall(),
      rules: this.#company.current?.rules ?? null,
      limits: {
        says: [...limitsInWords(policy, this.#loopback)],
        refused: refusedByCompany(policy, this.#loopback),
      },
      knows: this.#key !== null,
      refused: this.#refused !== null,
      accounts: this.#accounts,
      plugins: this.#plugins,
    });
  }

  /** The person's attempt to join, under way or failed. */
  joining(): CompanyJoining | null {
    if (!this.#attempt) return null;
    const { server, until } = this.#attempt;
    const late = this.#clock.monotonic() >= until;
    const problem =
      this.#attempt.problem ?? (late ? "The page was open for too long. Start again." : null);
    return { server, state: problem === null ? "waiting" : "failed", problem };
  }

  /** All of it for the person's apps; `surface` is where the one that asks is. */
  async answer(surface: HostApiServerContext["surface"]): Promise<CompanyAnswer> {
    return {
      company: this.state(),
      joining: this.joining(),
      finishOn: surface === "canonical" ? null : await this.#options.computerName(),
    };
  }

  async command(
    actor: PersonActor,
    command: CompanyCommand,
    surface: HostApiServerContext["surface"],
  ): Promise<CompanyCommandResult> {
    // The person's alone: never run for an agent's proposal, even one the person approved.
    if (actor.proposal)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    if (command.type === "company.join")
      return {
        type: command.type,
        launchUrl: await this.#exclusive(() => this.#begin(actor, command.server, surface)),
      };
    if (command.type === "company.cancel") {
      await this.#exclusive(() => this.#cancel(actor.userId, command.onlyFailed));
      return { type: command.type };
    }
    if (!this.state()) throw refused("This Opensteer doesn't belong to a company.");
    if (command.type === "company.leave") {
      await this.#exclusive(() => this.#leave());
      this.#wake();
    } else {
      this.#wake();
      await this.#drain.settled();
      if (this.#unheard && isJoined(this.#row))
        throw refused(
          `Opensteer couldn't reach ${companyName(this.#row, this.#folder)}. Check your connection, then try again.`,
        );
    }
    return { type: command.type };
  }

  /**
   * The person's browser is back from the company's server. In turn with `#cancel`: either this
   * comes first, or the attempt is over and earns nothing.
   */
  async returned(input: {
    readonly attemptId: IntegrationAuthAttemptId;
    readonly browserBinding: string;
    readonly parameters: URLSearchParams;
    readonly state: string;
  }): Promise<CompanyJoinPage> {
    return this.#exclusive(async () => {
      const problem = await this.#returned(input);
      if (problem !== null) return notJoined(problem);
      return {
        joined: true,
        title: `Joined ${companyName(this.#row!, this.#folder)}`,
        detail: "Go back to Opensteer. You can close this tab.",
      };
    }).finally(() => this.#wake());
  }

  /** Null once joined, else why not. */
  async #returned(input: Parameters<CompanyService["returned"]>[0]): Promise<string | null> {
    const { attemptId: id, browserBinding, parameters, state } = input;
    const { attempts } = this.#options;
    const claimed = await attempts.claim({ id, browserBinding, flow: "company", state });
    if (!claimed) return startAgain;
    const { server, verifier } = claimed.payload;
    const [code, ...more] = parameters.getAll("code");
    let problem: string | null = startAgain;
    try {
      if (parameters.has("error"))
        problem =
          parameters.get("error") === "declined"
            ? "You chose not to join. Nothing changed."
            : "The company's server refused this computer. Ask the company's IT.";
      else if (server && verifier && code && !more.length)
        problem = await this.#join(server, { code, verifier });
    } finally {
      if (server && problem !== null) this.#fail(id, server, problem);
    }
    await (problem === null ? attempts.complete(id) : attempts.fail(id, "denied"));
    return problem;
  }

  /**
   * What became of the company's AI accounts, whole, each time a pass over them ends, a withdrawal
   * included (then the list is empty). `applied` is the value the pass worked from: a report on
   * rules that are not in force any more says nothing and is dropped.
   */
  reportAccounts(applied: CompanyInForce, accounts: readonly CompanyAccountReport[]): void {
    if (applied !== this.#company.current || isDeepStrictEqual(accounts, this.#accounts)) return;
    this.#accounts = accounts;
    this.#reported();
  }

  /** The same for its plugins. One that is only offered is in the list too. */
  reportPlugins(applied: CompanyInForce, plugins: readonly CompanyPluginReport[]): void {
    if (applied !== this.#company.current || isDeepStrictEqual(plugins, this.#plugins)) return;
    this.#plugins = plugins;
    this.#reported();
  }

  #reported(): void {
    this.#tell();
    // Everything the company gave may be gone now, and with it the last trace of the company.
    if (this.#row?.leftAt) this.#wake();
  }

  // One pass: the folder, a leave on its way, the question to the server.

  async #pass(): Promise<Date | BackoffNoLaterThan> {
    const looked = this.#looked;
    this.#looked = false;
    // In about a minute again, and not all computers of a company at once.
    let wait = minute * (0.9 + 0.2 * (this.#options.random ?? Math.random)());
    // Sealed, this Home is being copied, and nothing in it changes.
    const release = this.#options.admit();
    if (!release) return new Date(this.#clock.wall() + wait);
    try {
      if (!looked) await this.#follow();
      await this.#speak();
    } finally {
      release();
    }
    if (this.#goneAt !== null)
      wait = Math.min(wait, Math.max(0, this.#goneAt - this.#clock.monotonic()));
    const next = new Date(this.#clock.wall() + wait);
    // It may be right in seconds, so nobody waits a minute for the next look.
    const passing = this.#content?.kind === "unusable" && this.#content.passing;
    return passing ? { backoffNoLaterThan: next } : next;
  }

  /**
   * What there is to say to a company's server. A Home that took over from this one has the same
   * key until it traded it, so none goes back while this one is not sure to be the main computer.
   */
  async #speak(): Promise<void> {
    if (!this.#owed.length && !this.#row?.leftAt && !isJoined(this.#row)) return;
    const speaks = await this.#options.mainComputer();
    if (speaks === "yes") {
      for (const back of this.#owed.splice(0)) back();
      if (this.#row?.leftAt) await this.#finishLeaving();
    }
    if (speaks !== "no" && isJoined(this.#row)) await this.#checkIn(this.#row, speaks);
  }

  async #follow(): Promise<void> {
    const change = await this.#look();
    if (change === undefined) return;
    try {
      await this.#writeFolder(change);
    } catch (error) {
      // It is not written, so the next look sees it as new.
      this.#content = undefined;
      throw error;
    }
    await this.#endForeignAttempt();
  }

  /** What the folder makes of the row. The key goes back only once it is written that it does. */
  async #writeFolder(change: Change | null): Promise<void> {
    const row = this.#row;
    const key = this.#key;
    await this.#write(change);
    if (this.#key !== key) this.#handBack(row, key);
  }

  /** A page still open for another company leads nowhere once the folder says whose this is. */
  async #endForeignAttempt(): Promise<void> {
    const { id, problem, server } = this.#attempt ?? {};
    if (!id || !server || problem) return;
    const folder = this.#folder;
    if (folder.kind !== "rules" && (folder.kind !== "lock" || folder.server === server)) return;
    const refusal = await this.#mayNotJoin(server);
    if (refusal) this.#fail(id, server, refusal);
  }

  /** What the folder makes of the row, if it changed: null to remove it, undefined for nothing. */
  async #look(): Promise<Change | null | undefined> {
    const found = await this.#options.folder.read();
    const content = this.#wasThere() || this.#row ? found : ofAdministrators(found);
    if (content !== this.#content) {
      this.#content = content;
      this.#goneAt = null;
      if (content.kind === "none" && this.#wasThere()) {
        // Tools that replace a folder delete it first. Nothing is taken back for that.
        this.#goneAt = this.#clock.monotonic() + minute;
        this.#folder = beingReplaced(this.#folder, this.#row);
        return {};
      }
    } else if (this.#goneAt !== null && this.#goneAt <= this.#clock.monotonic())
      this.#goneAt = null;
    else return undefined;
    this.#folder = meaningOf(content);
    const row = this.#row;
    const folder = this.#folder;
    switch (folder.kind) {
      case "none":
        if (row?.source === "folder") return { leftAt: row.leftAt ?? this.#wall() };
        // It only waited to join, and nothing was ever given to it.
        return row?.locked && !isJoined(row) && row.lastAnswer === null ? null : row && {};
      case "unusable":
        if (row && !row.leftAt) return {};
        // What a company still had to take back waits too, until the folder says whose this is.
        return { ...nothing, source: "folder" };
      case "rules":
        // A Home that belongs to a company under a lock is ended by that company alone.
        if (isJoined(row) && row.locked) return {};
        // Else the administrator of this computer counts, whatever the person had joined.
        return { ...nothing, source: "folder", name: folder.rules.name };
      case "lock":
        if (isJoined(row)) {
          // One joined by choice belongs to the company now, if its person is the Account's.
          const same = !row.locked && row.server === folder.server;
          return same && (await this.#isAccount(row.person)) ? { locked: true } : {};
        }
        if (row?.server === folder.server && !row.leftAt) return { locked: true };
        return { ...nothing, source: "server", server: folder.server, locked: true };
    }
  }

  /** This Home knows of a folder here, also from before it started. */
  #wasThere(): boolean {
    if (this.#folder.kind !== "none") return true;
    const row = this.#row;
    if (!row || row.leftAt) return false;
    return row.source === "folder" || (row.locked && !isJoined(row) && row.lastAnswer === null);
  }

  // Joining

  async #begin(
    actor: PersonActor,
    typed: string,
    surface: HostApiServerContext["surface"],
  ): Promise<string> {
    const { attempts, computerName, publicOrigin } = this.#options;
    const server = companyServerOrigin(typed);
    if (!server)
      throw new OpensteerError({
        code: "bad_request",
        reason: "company-address",
        message: "Enter the address of your company's server, such as opensteer.example.com.",
      });
    // The company's page sends the browser back to this Home's own address, nowhere else.
    if (surface !== "canonical") throw refused(`Finish this on ${await computerName()}.`);
    const problem = await this.#mayNotJoin(server);
    if (problem) throw refused(problem);
    // Its page opens next, and nobody would ever come back from a wrong address.
    const answers = await this.#options.wire.greets(server);
    if (answers !== "yes") {
      const { host } = new URL(server);
      const unanswered =
        answers === "no"
          ? `${host} isn't a company's server. Check the address, then try again.`
          : `Opensteer couldn't reach ${host}. Check the address and your connection, then try again.`;
      this.#attempt = { id: null, server, until: 0, problem: unanswered };
      this.#tell();
      throw refused(unanswered);
    }
    const verifier = randomBytes(32).toString("base64url");
    const computer = (await computerName()).slice(0, 255);
    const started = await attempts.begin({
      flow: "company",
      id: createIntegrationId("oauthAttempt"),
      ownerUserId: actor.userId,
      surface: "desktop",
      payload: async (state) => {
        const url = new URL("/join", server);
        url.search = new URLSearchParams({
          state,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          return: new URL(companyCallbackPath, publicOrigin).href,
          computer,
          platform: companyPlatform,
        }).toString();
        return { authorizationUrl: url.href, payload: { server, verifier } };
      },
    });
    const launch = new URL(
      `/v1/integration-authorizations/${started.attemptId}/launch`,
      publicOrigin,
    );
    launch.searchParams.set("ticket", started.launchTicket);
    const until = this.#clock.monotonic() + integrationAuthAttemptLifetimeMilliseconds;
    this.#attempt = { id: started.attemptId, server, until, problem: null };
    this.#tell();
    return launch.href;
  }

  /** An attempt came to nothing. The person may have begun another one since, which goes on. */
  #fail(id: string, server: string, problem: string): void {
    if (this.#attempt && this.#attempt.id !== id) return;
    this.#attempt = { id, server, until: 0, problem };
    this.#tell();
  }

  /** Why this Home cannot join that server, in one sentence. */
  async #mayNotJoin(server: string): Promise<string | null> {
    const row = this.#row;
    const folder = this.#folder;
    if (folder.kind === "rules" || folder.kind === "unusable")
      return "This computer's administrator sets the rules here, so it can't join a company's server.";
    if (folder.kind === "lock" && isJoined(row) && row.locked && row.server !== folder.server)
      return `This Opensteer belongs to ${row.name ?? row.server}, and this computer to another company.`;
    const only = folder.kind === "lock" ? folder.server : row?.locked ? row.server : null;
    if (only && server !== only)
      return `This computer belongs to ${new URL(only).host}. It can't join another company.`;
    if (only) {
      await this.#options.account.refresh().catch(() => undefined);
      if ((await this.#options.account.email()) === null) return signInFirst;
    }
    if (!isJoined(row) || this.closed) return null;
    const name = companyName(row, folder);
    if (row.server !== server) return `This Opensteer already belongs to ${name}. Leave it first.`;
    return this.state()?.status === "join-again"
      ? null
      : `This Opensteer already belongs to ${name}.`;
  }

  /** Trades the code for being known by a new key: null once that is written down, else why not. */
  async #join(
    server: string,
    earned: { readonly code: string; readonly verifier: string },
  ): Promise<string | null> {
    // Another attempt may have joined, or the folder changed, while the person was away.
    await this.#follow();
    const problem = await this.#mayNotJoin(server);
    if (problem) return problem;
    const { account, hostInstanceId, wire } = this.#options;
    const key = makeCompanyKey();
    const asked = this.#now();
    const answer = await wire.exchange(server, { ...earned, key });
    if (answer.kind === "refused")
      return answer.code === "too-many-computers" ? tooManyComputers : startAgain;
    const joined = answer.kind === "joined" ? answer.joined : await this.#known(server, key);
    if (!joined) {
      void wire.giveBack(server, key);
      return `${new URL(server).host} didn't answer. Go back to Opensteer and start again.`;
    }
    const { person, company } = joined;
    const row = this.#row;
    const locked = this.#folder.kind === "lock" || row?.locked === true;
    // The rules it has go on while the same company sends its newest.
    const same = isJoined(row) && row.server === server;
    const old = this.#key;
    try {
      await this.#write(
        {
          ...(same ? {} : { ...nothing, joinedAt: this.#wall() }),
          source: "server",
          server,
          locked,
          ...(company && { name: company.name, supportUrl: company.supportUrl ?? null }),
          person,
          instance: hostInstanceId,
          nextKeySealed: null,
          leftAt: null,
          ...goodAnswer(asked, same ? this.#rules : null),
        },
        { key, trusted: true },
      );
    } catch (error) {
      if (!(error instanceof AnotherAccount)) throw error;
      await wire.giveBack(server, key);
      const email = await account.email();
      return email === null
        ? signInFirst
        : `You signed in to ${company?.name ?? new URL(server).host} as ${person.email}, but to Opensteer as ${email}. Use the same person for both.`;
    }
    // Not before the company stands: an app that asks in between would hear of neither.
    this.#attempt = null;
    this.#answered(asked);
    // The key before this one, if its server still knows it, is nobody's now.
    this.#handBack(row, old);
    return null;
  }

  /** The answer alone may have been lost: then the server knows the key, and says whose it is. */
  async #known(
    server: string,
    key: string,
  ): Promise<(Pick<CompanyJoined, "person"> & Partial<CompanyJoined>) | null> {
    const { instance, computer } = await this.#said();
    const asNew = { instance, computer, rules: null, secrets: null, problems: [] };
    const answer = await this.#options.wire.checkIn(server, key, asNew);
    return answer.kind === "news" ? { person: answer.news.person } : null;
  }

  /** Ends every attempt of the person, also one whose page is still open. A company stays. */
  async #cancel(ownerUserId: PersonActor["userId"], onlyFailed = false): Promise<void> {
    if (onlyFailed && this.joining()?.state !== "failed") return;
    await this.#options.attempts.cancelAll({ flow: "company", ownerUserId });
    this.#attempt = null;
    this.#tell();
  }

  // Checking in

  async #said(): Promise<CompanyCheckIn> {
    const reports = [...(this.#accounts ?? []), ...(this.#plugins ?? [])];
    return {
      instance: this.#options.hostInstanceId,
      rules: this.#rules?.revision ?? null,
      ...(this.#refused?.revision ? { refused: this.#refused.revision } : {}),
      secrets: this.#row?.secretsVersion ?? null,
      computer: {
        name: (await this.#options.computerName()).slice(0, 255),
        platform: companyPlatform,
        version: this.#options.version.slice(0, 200),
      },
      problems: [
        // Joined by choice before IT's file came: with nobody signed in as the person, IT learns why.
        ...(this.closed && this.#folder.kind === "lock" ? [{ code: "sign-in-needed" }] : []),
        ...(this.#refused
          ? [{ code: "rules-invalid", detail: this.#refused.problem.slice(0, 500) }]
          : []),
        ...(this.#rules?.later.length
          ? [{ code: "opensteer-outdated", detail: unknownWords(this.#rules) }]
          : []),
        ...reports.flatMap(({ code, detail, key }) =>
          code ? [{ code, about: key, ...(detail ? { detail: detail.slice(0, 500) } : {}) }] : [],
        ),
      ].slice(0, 500),
    };
  }

  /**
   * Asks the server, and writes down what it said, or only that this moment was: a clock that shows
   * less at the next start was set back.
   */
  async #checkIn(row: CompanyRow, speaks: "yes" | "held"): Promise<void> {
    // Another Home may have this key, so this one trades it for its own before anything else.
    const moved = row.instance !== this.#options.hostInstanceId;
    if (moved && speaks === "held") return;
    const next = moved && this.#key ? await this.#nextKey(row) : undefined;
    const sent = this.#now();
    const answer = this.#key
      ? await this.#options.wire.checkIn(row.server!, this.#key, {
          ...(await this.#said()),
          ...(next ? { newKey: companyKeyHash(next) } : {}),
        })
      : ({ kind: "none" } as const);
    this.#unheard = this.#key !== null && answer.kind === "none";
    if (answer.kind === "news") return this.#apply(answer.news, sent, next);
    if (answer.kind === "ended") {
      const { source, server, name, supportUrl, locked, person, joinedAt } = row;
      const kept = { source, server, name, supportUrl, locked, person, joinedAt };
      this.#refused = null;
      return this.#write({ ...nothing, ...kept, lastAnswer: "ended" });
    }
    const change: Change = {};
    if (answer.kind === "unknown" || (answer.kind === "no-rules" && !this.#rules))
      change.lastAnswer = answer.kind;
    // Over by either clock, it is over until the next good answer, whatever somebody sets here.
    const until = row.freshUntil?.getTime();
    if (
      until !== undefined &&
      (until <= this.#clock.wall() || this.#deadline <= this.#clock.monotonic())
    )
      change.freshUntil = new Date(0);
    await this.#write(change);
  }

  /** The key this Home will have instead of the one that came with a move, the same until it has. */
  async #nextKey(row: CompanyRow): Promise<string> {
    const kept = row.nextKeySealed && (await this.#unseal("next-key", row.nextKeySealed)).key;
    if (kept) return kept;
    const key = makeCompanyKey();
    await this.#write({ nextKeySealed: await this.#seal("next-key", { key }) });
    return key;
  }

  /** News, whole or not at all: rules that cannot be used keep the ones before and their secrets. */
  async #apply(news: CompanyNews, sent: Moment, next: string | undefined): Promise<void> {
    // Another name or address of the person is news too. It never ends or closes anything here.
    const change: Change = { person: news.person };
    let rules: CompanyRules | undefined;
    const parsed = news.rules && parseCompanyRules(news.rules);
    const tooMany = news.secrets && companySecretsProblem(news.secrets.values);
    const problem = tooMany || (parsed && !parsed.ok ? parsed.problem : null);
    if (problem) this.#refused = { revision: news.rules?.revision ?? null, problem };
    else {
      if (parsed?.ok) {
        this.#refused = null;
        ({ rules } = parsed);
        change.rules = JSON.stringify(news.rules);
        if (rules.name) change.name = rules.name;
      }
      if (news.secrets && !this.#refused?.revision) {
        this.#refused = null;
        change.secretsVersion = news.secrets.version;
      }
    }
    if (next)
      Object.assign(change, { nextKeySealed: null, instance: this.#options.hostInstanceId });
    Object.assign(change, goodAnswer(sent, rules ?? this.#rules));
    await this.#write(change, {
      trusted: true,
      ...(rules ? { rules } : {}),
      ...(next ? { key: next } : {}),
      ...(change.secretsVersion ? { secrets: news.secrets!.values } : {}),
    });
    this.#answered(sent);
  }

  /** From here on the last good answer counts as long as the row says, also by the other clock. */
  #answered(at: Moment): void {
    const until = this.#row?.freshUntil;
    this.#deadline = until ? at.monotonic + until.getTime() - at.wall : Number.POSITIVE_INFINITY;
  }

  // Leaving

  async #leave(): Promise<void> {
    const row = this.#row;
    if (!row || row.leftAt) return;
    if (row.source === "folder")
      throw refused("This computer's administrator set these rules. Only they can take them away.");
    if (row.locked || this.#folder.kind === "lock")
      throw refused(
        `This computer belongs to ${companyName(row, this.#folder)}. Only they can end that.`,
      );
    if (this.#folder.kind === "unusable")
      throw refused("The rules on this computer can't be used now. Leave once they can.");
    this.#attempt = null;
    this.#refused = null;
    const { server, keySealed, instance } = row;
    await this.#write({ ...nothing, server, keySealed, instance, leftAt: this.#wall() });
  }

  /**
   * The key goes back, and once all the company gave is taken away, so does the row. A server that
   * gave no answer for a day may be gone for good, or its address somebody else's: to a company's
   * server a Home that let its key go is one that is never seen again.
   */
  async #finishLeaving(): Promise<void> {
    const { keySealed, leftAt, server } = this.#row!;
    if (keySealed) {
      const back = !server || !this.#key || (await this.#options.wire.giveBack(server, this.#key));
      if (!back && this.#clock.wall() < leftAt!.getTime() + day) return;
      await this.#write({ keySealed: null });
    }
    if (this.#accounts && this.#plugins) await this.#write(null);
  }

  /**
   * The key of a row this Home will not use any more goes back in the next pass that may. A server
   * that is away then keeps it as one never seen again.
   */
  #handBack(row: CompanyRow | undefined, key: string | null): void {
    const server = row?.server;
    if (!server || !key) return;
    this.#owed.push(() => void this.#options.wire.giveBack(server, key));
  }

  // What is written, and what follows from it

  /**
   * Writes a change, and with it the hold it comes to, and puts the rules it comes to in force. An
   * empty change works that out anew.
   */
  async #write(
    change: Change | null,
    more: {
      readonly key?: string;
      /** Those of `change.rules`. */
      readonly rules?: CompanyRules;
      readonly secrets?: Readonly<Record<string, string>>;
      /** A good answer was just there, so this clock is right. */
      readonly trusted?: boolean;
    } = {},
  ): Promise<void> {
    const before = this.#row;
    const now = this.#wall();
    // A clock that shows less than it did was set back, unless the server just said otherwise.
    const updatedAt = before && !more.trusted && before.updatedAt > now ? before.updatedAt : now;
    if (change && more.key) change.keySealed = await this.#seal("key", { key: more.key });
    if (change && more.secrets) change.secretsSealed = await this.#seal("secrets", more.secrets);
    const { rules: text, ...columns } = change ?? { rules: null };
    const row = change && ({ ...emptyRow, ...before, ...columns, updatedAt } as CompanyRow);
    const rules = text === undefined ? this.#rules : (more.rules ?? null);
    const secrets = more.secrets
      ? new Map(Object.entries(more.secrets))
      : row?.secretsSealed
        ? this.#secrets
        : noSecrets;
    const inForce = row && this.#inForce(row, { rules, secrets });
    const written = row && { ...change, heldBecause: (row.heldBecause = inForce!.held) };
    const running = this.#company.current;
    let tell = (): void => undefined;
    try {
      await writeCompanyConnection(this.#options.database, written, updatedAt, async (kept) => {
        // Under a lock a Home is joined only as the person whose Account it is in, and stays in it.
        if (row && change?.locked && isJoined(row) && !(await this.#isAccount(row.person, kept)))
          throw new AnotherAccount();
        tell = this.#company.swap(inForce);
      });
    } catch (error) {
      this.#company.swap(running);
      throw error;
    }
    this.#row = row ?? undefined;
    this.#rules = rules;
    this.#secrets = secrets;
    this.#key = more.key ?? (row?.keySealed ? this.#key : null);
    tell();
    // What was in force until now may have run out in sleep, or while this was written: whoever saw
    // that waits, and nobody has told of it.
    this.#tell(companyHold(before, this.#wall()) !== null);
  }

  /** Tells whoever has to know what is different now. `waited`: new work did until this moment. */
  #tell(waited = false): void {
    const state = this.state();
    // The times move with every answer, and are read with `company.get`.
    const reads = JSON.stringify(state && { ...state, lastAnswerAt: null, freshUntil: null });
    const held = companyHold(this.#row, this.#wall()) !== null;
    const { closed } = this;
    const told = this.#told;
    this.#told = { state: reads, closed, held };
    if (closed && !told.closed) for (const listener of this.#gateListeners) listener();
    if (reads !== told.state) this.#options.changed();
    if ((told.held || waited) && !held) this.#options.workMayStart();
  }

  /** What the company gives by the row, whose own rules and secrets are `own`, and the folder. */
  #given(
    row: CompanyRow,
    own: Pick<CompanyInForce, "rules" | "secrets">,
  ): Pick<CompanyInForce, "rules" | "secrets"> {
    const folder = this.#folder;
    if (row.source === "folder") {
      if (folder.kind === "rules") return folder;
      // What the folder said last, or nothing at all when this Home started like this.
      if (folder.kind === "unusable" && this.#company.current) return this.#company.current;
    } else if (isJoined(row) && own.rules) return own;
    return { rules: null, secrets: noSecrets };
  }
  #inForce(row: CompanyRow, own: Pick<CompanyInForce, "rules" | "secrets">): CompanyInForce {
    const { rules, secrets } = this.#given(row, own);
    // One that ended takes back what it gave, whatever this computer's folder looks like.
    const suspended = this.#folder.kind === "unusable" && row.lastAnswer !== "ended";
    const closed = companyGateClosed(row, this.#folder);
    const held = companyHolds(row, this.#folder, rules !== null);
    const next = companyInForce({ rules, name: row.name, secrets, suspended, held, closed });
    const now = this.#company.current;
    // The same value while nothing in it changed, so that nobody works through it again.
    return now?.rules === rules &&
      now.secrets === secrets &&
      now.suspended === suspended &&
      now.held === held &&
      now.closed === closed &&
      now.policy?.by === next.policy?.by
      ? now
      : next;
  }

  /**
   * Reads the row and opens what it keeps sealed, and judges its last answer by a clock that may
   * have been set: the change that says the answer is over, if it is.
   */
  async #open(): Promise<Change> {
    const kept = await readCompanyConnection(this.#options.database);
    if (!kept) return {};
    const { rules, ...row } = kept;
    this.#row = row;
    if (row.keySealed)
      this.#key = (await this.#unseal("key", row.keySealed).catch(() => null))?.key ?? null;
    if (row.secretsSealed)
      this.#secrets = await this.#unseal("secrets", row.secretsSealed).then(
        (values) => new Map(Object.entries(values)),
        () => noSecrets,
      );
    // Rules an older app took and this one does not are as good as none: new work waits for others.
    const parsed = rules && parseCompanyRules(JSON.parse(rules) as CompanyBundle);
    if (parsed && parsed.ok) this.#rules = parsed.rules;
    const now = this.#now();
    if (row.freshUntil && now.wall + clockSlack < row.updatedAt.getTime())
      return { freshUntil: new Date(0) };
    this.#answered(now);
    return {};
  }

  // Small things

  /** The person the company's server knows is the one this Home's Account is. */
  async #isAccount(
    person: { readonly email: string } | null,
    transaction?: Kysely<DatabaseSchema>,
  ): Promise<boolean> {
    const account = await this.#options.account.email(transaction);
    return account !== null && person !== null && foldEmail(account) === foldEmail(person.email);
  }

  async #seal(what: string, value: Readonly<Record<string, string>>): Promise<Buffer> {
    return (await this.#options.vault.seal(value, sealedAs(what))).envelope;
  }
  #unseal(what: string, sealed: Buffer): Promise<Readonly<Record<string, string>>> {
    return this.#options.vault.open(sealed, sealedAs(what));
  }

  #wake(): void {
    if (this.#running) this.#drain.wake();
  }
  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#work.then(work, work);
    this.#work = run.catch(() => undefined);
    return run;
  }
  #wall(): Date {
    return new Date(this.#clock.wall());
  }
  #now(): Moment {
    return { wall: this.#clock.wall(), monotonic: this.#clock.monotonic() };
  }
}

export const notJoined = (detail: string): CompanyJoinPage => ({
  joined: false,
  title: "Not joined",
  detail,
});
export const startAgain = "This sign-in is over. Go back to Opensteer and start again.";
const signInFirst = "Sign in to Opensteer with your work account first.";
const tooManyComputers =
  "You have joined with as many computers as your company allows. End one of them there first.";
const refused = (message: string) =>
  new OpensteerError({ code: "conflict", reason: "company-unavailable", message });
const sealedAs = (what: string) => ({
  purpose: "company-connection",
  recordId: what,
  scope: "home",
});

const emptyRow = { ...nothing, source: "server", heldBecause: null } as const;
/**
 * What a good answer to a question asked at `at` writes down: when it was, and how long new work
 * may go on by it. `rules` are those in force with it.
 */
function goodAnswer({ wall }: Moment, rules: CompanyRules | null): Change {
  const hours = rules?.offlineHours ?? null;
  const freshUntil = hours === null ? null : new Date(wall + hours * hour);
  return { lastAnswer: "ok", lastAnswerAt: new Date(wall), freshUntil };
}
