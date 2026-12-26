import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access";
import { createId, type HostInstanceId, type UserId } from "@opensteer/core";
import {
  wholeCompanyOf,
  IntegrationAuthAttemptStore,
  readCompanyConnection,
  type CompanyConnection,
  type DatabaseSchema,
} from "@opensteer/database";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import type { CompanyJoining, CompanyState, HostApiServerContext } from "@opensteer/protocol";
import type { SystemFolderContent } from "@opensteer/shared/systemFolder";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { createHash } from "node:crypto";
import { DefaultIntegrationAuthAttemptLifecycle } from "../access/integration-auth-attempt-service.js";
import { personActor } from "../commands/actor.js";
import { registeredHostRoutes } from "../server.js";
import { CompanyService, type CompanyJoinPage } from "./company-service.js";
import type { TestCompanyServer } from "./company-server.test-support.js";
import { CompanyWire } from "./company-wire.js";

export const hour = 60 * 60 * 1_000;
/** Both clocks of a Home, which stand still until the test moves them. */
class TestClock {
  #wall = Date.parse("2026-12-23T08:00:00.000Z");
  #monotonic = 0;
  readonly wall = () => this.#wall;
  readonly monotonic = () => this.#monotonic;
  pass(milliseconds: number) {
    this.#wall += milliseconds;
    this.#monotonic += milliseconds;
  }
  /** Somebody sets the clock of the computer. */
  set(milliseconds: number) {
    this.#wall += milliseconds;
  }
}

/**
 * What the company side does to anything outside its memory goes through here, under a name, so
 * that a test can end the Host right before or right after it.
 */
export const steps: { around<T>(what: string, work: () => Promise<T>): Promise<T> } = {
  around: (_what, work) => work(),
};

/** What an administrator put into the System folder. */
export const systemFolder = (
  settings: object,
  more: {
    readonly files?: Readonly<Record<string, string>>;
    readonly secrets?: Readonly<Record<string, string>>;
  } = {},
): SystemFolderContent => {
  const files = { ...more.files, "settings.json": JSON.stringify(settings) };
  const revision = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { kind: "files", revision, files, secrets: more.secrets ?? {} };
};

/** Every route this Host has that a closed gate does not refuse. */
export async function answeringAtTheGate(app: FastifyInstance): Promise<readonly string[]> {
  const answering = new Set<string>();
  for (const { method, url } of registeredHostRoutes(app)) {
    const response = await app.inject({
      method: method as never,
      url: url.replace(/:[A-Za-z]+/gu, "x").replace("*", "x"),
      headers: apiVersionHeaders(),
      ...(["GET", "HEAD", "DELETE"].includes(method) ? {} : { payload: {} }),
    });
    const gated =
      response.statusCode === 409 &&
      (method === "HEAD" || response.body.includes('"reason":"company-gate"'));
    if (!gated) answering.add(`${method === "HEAD" ? "GET" : method} ${url}`);
  }
  return [...answering].sort();
}

const ownVault = new AesGcmSecretVault(
  new StaticEncryptionKeyProvider(new Map([[1, Buffer.alloc(32, 7)]]), 1),
);

/** The minute between two looks at the System folder is up, and what the look led to is done. */
export async function minuteUp(service: CompanyService): Promise<void> {
  service.start();
  await service.settled();
}

/** The company side of a Home on a real database, started and stopped by the test. */
export function testHome(options: {
  readonly database: Kysely<DatabaseSchema>;
  readonly owner: UserId;
  readonly clock?: TestClock;
  /** What it seals the company's keys with, for a Home that a whole Host opens afterwards. */
  readonly vault?: AesGcmSecretVault;
}) {
  const { database, owner, vault = ownVault } = options;
  const clock = options.clock ?? new TestClock();
  const told = { changed: 0, workMayStart: 0, gateClosed: 0, errors: [] as unknown[] };
  const home = {
    clock,
    told,
    account: "ann@acme.example" as string | null,
    folder: { kind: "none" } as SystemFolderContent,
    looks: 0,
    requests: 0,
    instance: createId("hostInstance") as HostInstanceId,
    mainComputer: "yes" as "yes" | "held" | "no",
    sealed: false,
    fetch: undefined as typeof fetch | undefined,
    service: undefined as unknown as CompanyService,
  };
  const attempts = new DefaultIntegrationAuthAttemptLifecycle({
    store: new IntegrationAuthAttemptStore(database),
    vault,
  });
  const create = (): CompanyService => {
    wholeCompanyOf(database).set(null);
    const service = new CompanyService({
      database,
      folder: {
        read: async () => {
          home.looks += 1;
          return home.folder;
        },
      },
      wire: new CompanyWire({
        fetch: (input, init) => {
          home.requests += 1;
          const what = `${init?.method} ${new URL(String(input)).pathname}`;
          return steps.around(what, () => (home.fetch ?? fetch)(input, init));
        },
      }),
      vault,
      attempts: {
        begin: (input) => attempts.begin(input),
        cancelAll: (input) => attempts.cancelAll(input),
        claim: (input) => steps.around("claim", () => attempts.claim(input)),
        complete: (id) => steps.around("complete", () => attempts.complete(id)),
        fail: (id, reason) => steps.around("fail", () => attempts.fail(id, reason)),
      },
      hostInstanceId: home.instance,
      publicOrigin: "http://127.0.0.1:4310",
      version: "1.2.3",
      computerName: async () => "Ann's Mac",
      account: { email: async () => home.account, refresh: async () => undefined },
      mainComputer: async () => home.mainComputer,
      admit: () => (home.sealed ? undefined : () => undefined),
      changed: () => (told.changed += 1),
      workMayStart: () => (told.workMayStart += 1),
      onError: (error) => told.errors.push(error),
      clock,
      random: () => 0.5,
    });
    service.onGateClosed(() => (told.gateClosed += 1));
    return (home.service = service);
  };
  /** A start of the Host: everything it knows comes from the row and the folder. */
  const start = async (options: { readonly ask?: boolean } = {}) => {
    const service = create();
    await service.load((await readCompanyConnection(database)) !== undefined);
    // A test may look at what a start has in force before it asks anybody.
    if (options.ask !== false) service.start();
    await settled();
    return service;
  };
  const person = personActor({
    session: { id: "ses_1", user: { id: owner } },
  } as unknown as HostApiServerContext);
  const command = (
    type: "company.leave" | "company.check" | "company.join" | "company.cancel",
    more: object = {},
    surface: "canonical" | "personal-remote" = "canonical",
  ) => home.service.command(person, { idempotencyKey: "k", type, ...more } as never, surface);
  /** All passes that were under way have ended. */
  const settled = () => home.service.settled();

  /** The person's browser, from the launch address to the company's server. */
  const launch = async (server: string) => {
    const { launchUrl } = (await command("company.join", { server })) as { launchUrl: string };
    const url = new URL(launchUrl);
    const attemptId = url.pathname.split("/")[3]! as never;
    const launched = await attempts.launch({
      id: attemptId,
      launchTicket: url.searchParams.get("ticket")!,
    });
    if (!launched) throw new Error("The launch was refused");
    return { attemptId, ...launched };
  };
  const back = (launched: Awaited<ReturnType<typeof launch>>, url: URL): Promise<CompanyJoinPage> =>
    home.service.returned({
      attemptId: launched.attemptId,
      browserBinding: launched.browserBinding,
      parameters: url.searchParams,
      state: url.searchParams.get("state")!,
    });
  const join = async (
    company: TestCompanyServer,
    email = "ann@acme.example",
    answer: "yes" | "no" = "yes",
  ) => {
    const launched = await launch(company.url);
    const page = await back(
      launched,
      await company.visit(launched.authorizationUrl, email, answer),
    );
    await settled();
    return page;
  };
  /** Time goes by, minute by minute as the Home would notice it. */
  const wait = async (milliseconds: number) => {
    clock.pass(milliseconds);
    if (home.service.state())
      await command("company.check").catch((error: { readonly reason?: string }) => {
        // Said to the person who asks, when the server gives no answer.
        if (error.reason !== "company-unavailable") throw error;
      });
    else await minuteUp(home.service);
    await settled();
  };
  return Object.assign(home, {
    person,
    create,
    start,
    command,
    settled,
    launch,
    back,
    join,
    wait,
    state: (): CompanyState | null => home.service.state(),
    joining: (): CompanyJoining | null => home.service.joining(),
    row: (): Promise<CompanyConnection | undefined> => readCompanyConnection(database),
    /** What the other parts of the Home report once they took everything back, or applied it. */
    takenBack: async () => {
      const applied = wholeCompanyOf(database).current;
      if (applied) {
        home.service.reportAccounts(applied, []);
        home.service.reportPlugins(applied, []);
      }
      await settled();
    },
  });
}
export type TestHome = ReturnType<typeof testHome>;
