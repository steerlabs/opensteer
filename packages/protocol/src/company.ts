import {
  companyServerOrigin,
  notAllowedBy,
  ThreadAccessModeSchema,
  threadAccessModeAtMost,
  type CompanyPolicy,
} from "@opensteer/core";
import { z } from "zod";
import type { RunnerHarnessDriver } from "./runner.js";

/** Clients gate `company.get` and the `company.*` commands on this Host capability. */
export const companyCapability = "company-v1" as const;

/** The app's page of the company it works for, or of the one a link names, to join. */
export const companyPath = "/settings/company";
/** The same page for joining `server`: it shows the address and never joins by itself. */
export const companyJoinPath = (server: string) =>
  `${companyPath}?${new URLSearchParams({ server })}` as const;

/** The server a link names, only as its bare origin: what is shown is all there is to it. */
export function companyLinkServer(search: URLSearchParams): string | null {
  const [server, ...more] = search.getAll("server");
  return server && more.length === 0 && companyServerOrigin(server) === server ? server : null;
}

/**
 * The desktop app's link to that page, `<applicationId>:/company?server=<origin>`: IT's own page
 * makes it. A later one may say more in it, which this version does not use.
 */
export function parseCompanyDeepLink(value: string, applicationId: string): string | null {
  const url = value.includes("#") ? null : URL.parse(value);
  return url?.protocol === `${applicationId}:` && !url.host && url.pathname === "/company"
    ? companyLinkServer(url.searchParams)
    : null;
}

/** Who gave an AI account, plugin or catalog entry: the company. Absent on the person's own. */
export const GivenByCompanySchema = z.object({
  /** Nobody here edits what the company gave. This also lets nobody here remove it. */
  required: z.boolean(),
});
export type GivenByCompany = z.infer<typeof GivenByCompanySchema>;

/** Every `problem` is a finished sentence for the person. */
const problem = z.string().min(1).max(2_000);
const name = z.string().min(1).max(200);
/**
 * A word the Home says where things stand with, plain text on the wire: a newer Home may say one
 * this version doesn't know. An app shows that one neutrally, with the Home's `problem`, and keeps
 * everything else it read.
 */
const word = <Known extends string>(): z.ZodType<Known | (string & {})> =>
  z.string().min(1).max(64);

/**
 * How things stand between this Home and its company:
 * - `not-joined`: this computer is locked to a company this Home has not joined;
 * - `active`: its rules are in force;
 * - `waiting`: no good answer for `offlineHours`, or no rules yet;
 * - `join-again`: the company's server does not know this computer any more. Work goes on;
 * - `ended`: the company ended this computer's access. A Home that joined by choice is back to
 *   normal, and says so until the person has read it: `company.leave` puts it away;
 * - `untrusted`: the System folder cannot be used, for the reason in `problem`.
 *
 * `waiting`, `untrusted` and, on a locked computer, `not-joined` and `ended` hold new work.
 */
export const companyStatuses = [
  "not-joined",
  "active",
  "waiting",
  "join-again",
  "ended",
  "untrusted",
] as const;
export type CompanyStatus = (typeof companyStatuses)[number];
export const companyAccountStates = ["ready", "waiting", "error", "off"] as const;
export type CompanyAccountState = (typeof companyAccountStates)[number];
export const companyPluginStates = ["installed", "offered", "waiting", "error"] as const;
export type CompanyPluginState = (typeof companyPluginStates)[number];

/**
 * The Home's `company` area. There is none without a company and without a lock: then the
 * `settings` resource leaves `company` out and `company.get` answers null for it.
 */
export const CompanyStateSchema = z.object({
  source: word<"server" | "folder">(),
  /** The origin of the company's server; null for rules IT put on the computer. */
  server: z.string().nullable(),
  name,
  supportUrl: z.string().nullable(),
  status: word<CompanyStatus>(),
  /**
   * This Home is in the company, whatever `status` says of it now: it joined and was not ended, or
   * IT put the rules on the computer.
   */
  joined: z.boolean(),
  /** IT tied this computer to the company. */
  locked: z.boolean(),
  canLeave: z.boolean(),
  person: z.object({ name: z.string(), email: z.string() }).nullable(),
  /** Since when this Home belongs to it; null for rules IT put on the computer. */
  joinedAt: z.iso.datetime().nullable(),
  lastAnswerAt: z.iso.datetime().nullable(),
  /** When new work begins to wait without a further answer; null for never. */
  freshUntil: z.iso.datetime().nullable(),
  revision: z.string().nullable(),
  limits: z.object({
    /** Each limit there is, as a finished sentence. None without a limit. */
    says: z.array(z.string().min(1).max(2_000)),
    /** Why this Home takes no more of the person's own, for each kind it is so of. */
    refused: z.object({
      accounts: problem.optional(),
      plugins: problem.optional(),
      agents: problem.optional(),
      /** To run agents and what they use. */
      computers: problem.optional(),
      /** Any device the person would sign in on. */
      phones: problem.optional(),
    }),
  }),
  provides: z.object({
    instructions: z.boolean(),
    skills: z.array(z.string()),
    accounts: z.array(
      z.object({
        key: z.string(),
        /** The AI account it became, once there is one. */
        id: z.string().optional(),
        name,
        state: word<CompanyAccountState>(),
        problem: problem.optional(),
      }),
    ),
    plugins: z.array(
      z.object({
        key: z.string(),
        /** The plugin it became, once there is one. */
        id: z.string().optional(),
        name,
        required: z.boolean(),
        state: word<CompanyPluginState>(),
        problem: problem.optional(),
      }),
    ),
  }),
  problem: problem.nullable(),
});
export type CompanyState = z.infer<typeof CompanyStateSchema>;
/** A kind of thing a company may keep the person's own of out. */
export type CompanyRefusable = keyof CompanyState["limits"]["refused"];

/**
 * The person's attempt to join: `waiting` for them in their browser, or `failed` for the reason in
 * `problem`. There is none once it ended well. A failed one stays until the next, until
 * `company.cancel`, or until the Home starts again.
 */
const CompanyJoiningSchema = z.object({
  server: z.string(),
  state: word<"waiting" | "failed">(),
  problem: problem.nullable(),
});
export type CompanyJoining = z.infer<typeof CompanyJoiningSchema>;

/** What `company.get` answers. */
export const CompanyAnswerSchema = z.object({
  company: CompanyStateSchema.nullable(),
  joining: CompanyJoiningSchema.nullable(),
  /** The computer where joining has to be done, when whoever asks cannot do it where they are. */
  finishOn: z.string().min(1).nullable(),
});
export type CompanyAnswer = z.infer<typeof CompanyAnswerSchema>;

/**
 * The `reason` of every refusal (409, `conflict`) of a Home that waits for its company: a locked
 * computer whose Home has not joined, or was ended. It answers `company.get`, `company.join` and
 * signing out, and nothing else.
 */
export const companyGateReason = "company-gate";

const idempotencyKey = z.string().trim().min(1).max(255);
/** The person only: an agent neither runs these nor asks for them. */
export const CompanyCommandSchema = z.discriminatedUnion("type", [
  /**
   * Starts joining. The company's page then asks the person in their browser. Refused, before any
   * browser opens, for an address where no company's server answers.
   */
  z.strictObject({
    idempotencyKey,
    type: z.literal("company.join"),
    /** As the person typed it: the Home says which server that is, or why it is none. */
    server: z.string().trim().min(1).max(2_048),
  }),
  /**
   * Ends the attempt to join that is under way, or puts away the one that failed. It never leaves a
   * company: when the joining ended well a moment before, nothing changes. `onlyFailed`: one that
   * is under way goes on.
   */
  z.strictObject({
    idempotencyKey,
    type: z.literal("company.cancel"),
    onlyFailed: z.literal(true).optional(),
  }),
  /** Leaves the company, or puts away the notice that it ended. */
  z.strictObject({ idempotencyKey, type: z.literal("company.leave") }),
  /** Asks the company's server now instead of at the next check-in. */
  z.strictObject({ idempotencyKey, type: z.literal("company.check") }),
]);
export type CompanyCommand = z.infer<typeof CompanyCommandSchema>;
export const CompanyCommandResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("company.join"), launchUrl: z.url() }),
  z.object({ type: z.literal("company.cancel") }),
  z.object({ type: z.literal("company.leave") }),
  z.object({ type: z.literal("company.check") }),
]);
export type CompanyCommandResult = z.infer<typeof CompanyCommandResultSchema>;

/**
 * An engine as the apps are told of it: the modes above the company's ceiling are not offered and
 * say why, and one with no mode left cannot be used. They are named also where the engine never had
 * them, so that an app knows of the ceiling: a task that asks for one runs in the engine's next
 * stricter mode (`enforceableAccessMode`), and the app shows the same.
 */
export function driverWithinCeiling(
  driver: RunnerHarnessDriver,
  policy: Pick<CompanyPolicy, "access" | "by"> | null,
): RunnerHarnessDriver {
  const ceiling = policy?.access;
  if (!ceiling || driver.readiness === "unavailable") return driver;
  const reason = notAllowedBy(policy);
  const within = driver.accessModes.filter((mode) => threadAccessModeAtMost(mode, ceiling));
  if (!within.length)
    return { driverKind: driver.driverKind, readiness: "unavailable", reason, withheld: true };
  const modes = ThreadAccessModeSchema.options.filter(
    (mode) => !threadAccessModeAtMost(mode, ceiling),
  );
  if (!modes.length) return driver;
  return { ...driver, accessModes: within, withheldAccessModes: { modes, reason } };
}
