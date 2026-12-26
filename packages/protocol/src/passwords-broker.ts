import {
  CardApprovalSchema,
  CardAvailabilitySchema,
  CardChoicesSchema,
  CardFieldSchema,
  CardPublicSchema,
} from "./card-use.js";
import {
  PasswordsBrokerAccountSchema,
  PasswordsBrokerAccountsSchema,
} from "./password-sign-in-accounts.js";
import { BrowserSiteSchema, DeploymentIdSchema } from "@opensteer/core";
import { z } from "zod";
import {
  PasswordSignInAvailabilitySchema,
  PasswordSignInRequesterSchema,
} from "./password-sign-in.js";
import { PersonFillPresenceSchema } from "./person-fill.js";

/**
 * The wire between Electron main and "Opensteer Passwords", the signed Swift
 * broker that owns the vault. Frames are 4-byte big-endian lengths followed by
 * UTF-8 JSON, over a Unix socket both ends verify by code signature. The Swift
 * side mirrors these shapes; `passwords-wire.json` pins both.
 *
 * Each field release revalidates the live transaction, selected login,
 * personal deployment/site consent and origin.
 */
export const passwordsBrokerProtocolVersion = 10;
export const PasswordsBrokerProtocolVersionSchema = z.literal(10);
export type PasswordsBrokerProtocolVersion = z.infer<typeof PasswordsBrokerProtocolVersionSchema>;
export const PasswordsPermissionVersionSchema = z.literal(6);
export const passwordsBrokerMaxFrameBytes = 256 * 1_024;

export const PasswordsBrokerMethodSchema = z.enum([
  "card.probe",
  "card.request",
  "card.approve",
  "card.release",
  "fill.accounts",
  "fill.begin",
  "hello",
  "phone.passcode",
  "phone.passcode-refused",
  "save.begin",
  "save.commit",
  "save.cancel",
  "status",
  "vault.current",
  "vault.erase",
  "window.open",
  "signin.probe",
  "signin.request",
  "signin.approve",
  "signin.commit",
  "signin.release",
  "signin.cancel",
]);
export type PasswordsBrokerMethod = z.infer<typeof PasswordsBrokerMethodSchema>;

export const PasswordsBrokerRequestEnvelopeSchema = z.strictObject({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  method: PasswordsBrokerMethodSchema,
  params: z.record(z.string(), z.unknown()),
});
export type PasswordsBrokerRequestEnvelope = z.infer<typeof PasswordsBrokerRequestEnvelopeSchema>;

export const PasswordsBrokerErrorCodeSchema = z.enum(["invalid", "unavailable", "internal"]);
export const PasswordsBrokerReplySchema = z.union([
  z.strictObject({
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    result: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    error: z.strictObject({
      code: PasswordsBrokerErrorCodeSchema,
      message: z.string().max(2_000),
    }),
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }),
  z.strictObject({
    event: z.literal("status.changed"),
    params: z.record(z.string(), z.unknown()),
  }),
]);
export type PasswordsBrokerReply = z.infer<typeof PasswordsBrokerReplySchema>;

export const PasswordsBrokerEmptySchema = z.strictObject({});

/** Which vault, as the broker calls it: `none` while there is none. */
export const PasswordsBrokerVaultNameSchema = z.strictObject({ vault: z.string().min(1).max(200) });
/** An iPhone this Mac drives, by the ID this Mac knows it by. */
const PasswordsBrokerPhoneIdSchema = z.string().min(1).max(128);
/** The window offers to save a passcode for each of these iPhones. */
export const PasswordsBrokerWindowOpenParamsSchema = z.strictObject({
  phones: z
    .array(z.strictObject({ id: PasswordsBrokerPhoneIdSchema, name: z.string().min(1).max(120) }))
    .max(64)
    .optional(),
});
/**
 * The passcode the person saved for one iPhone, for this Mac to type on it and for nothing else.
 * `refused`: the iPhone refused it, so it is kept back until the person saves it again.
 */
export const PasswordsBrokerPhonePasscodeParamsSchema = z.strictObject({
  phone: PasswordsBrokerPhoneIdSchema,
});
export const PasswordsBrokerPhonePasscodeResultSchema = z.discriminatedUnion("released", [
  z.strictObject({
    released: z.literal(true),
    /** Names what was saved, so that a refusal never counts against one saved since. */
    saved: z.string().min(1).max(64),
    value: z.string().min(1).max(64),
  }),
  z.strictObject({
    released: z.literal(false),
    reason: z.enum(["not-saved", "refused", "passwords-off", "unavailable"]),
  }),
]);
export type PasswordsBrokerPhonePasscodeResult = z.infer<
  typeof PasswordsBrokerPhonePasscodeResultSchema
>;
export const PasswordsBrokerPhonePasscodeRefusedParamsSchema = z.strictObject({
  phone: PasswordsBrokerPhoneIdSchema,
  saved: z.string().min(1).max(64),
});

export const PasswordsBrokerHelloParamsSchema = z.strictObject({
  client: z.strictObject({ version: z.string().min(1).max(64) }),
  protocolVersion: PasswordsBrokerProtocolVersionSchema,
});
export const PasswordsBrokerHelloResultSchema = z.strictObject({
  brokerVersion: z.string().min(1).max(64),
  development: z.boolean(),
  protocolVersion: PasswordsBrokerProtocolVersionSchema,
});

/**
 * `unsupported`: this Mac has no Secure Enclave or runs an unqualified macOS.
 * `needs-reset`: a vault exists that this Mac's keys cannot open (for example
 * after restoring another Mac's files, or one set up under an older key
 * policy); the person sets up again.
 */
export const PasswordsVaultStateSchema = z.enum([
  "not-set-up",
  "ready",
  "unsupported",
  "needs-reset",
]);
export type PasswordsVaultState = z.infer<typeof PasswordsVaultStateSchema>;

export const PasswordsBrokerStatusSchema = z.strictObject({
  agentSignIns: z.enum(["on", "off"]),
  personFill: z.enum(["on", "off"]),
  personSave: z.enum(["on", "off"]),
  vault: PasswordsVaultStateSchema,
});
export type PasswordsBrokerStatus = z.infer<typeof PasswordsBrokerStatusSchema>;

/** An HTTPS origin with a DNS name, as both the broker and the browser normalize it. */
export const PasswordsOriginSchema = z
  .string()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value;
    } catch {
      return false;
    }
  }, "Expected an exact HTTPS origin.");

export const PasswordsBrokerSignInProbeParamsSchema = z.strictObject({
  site: BrowserSiteSchema,
});
export type PasswordsBrokerSignInProbeParams = z.infer<
  typeof PasswordsBrokerSignInProbeParamsSchema
>;
export const PasswordsBrokerSignInProbeResultSchema = z.strictObject({
  passwords: PasswordSignInAvailabilitySchema,
});
export type PasswordsBrokerSignInProbeResult = z.infer<
  typeof PasswordsBrokerSignInProbeResultSchema
>;

export const PasswordsBrokerSignInRequestParamsSchema = z.strictObject({
  ...PasswordSignInRequesterSchema.shape,
  alwaysAsk: z.literal(true).optional(),
  protocolVersion: z.literal(10),
  permissionVersion: z.literal(6),
  expiresAt: z.iso.datetime({ offset: true }),
  site: BrowserSiteSchema,
  transactionId: z.uuid(),
  deploymentId: DeploymentIdSchema,
});
export type PasswordsBrokerSignInRequestParams = z.infer<
  typeof PasswordsBrokerSignInRequestParamsSchema
>;

/** The authorized login's public descriptor. No field value is released. */
export const PasswordsBrokerLoginSchema = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  account: z.string().max(200),
  hasTOTP: z.boolean(),
});
export type PasswordsBrokerLogin = z.infer<typeof PasswordsBrokerLoginSchema>;

export {
  PasswordsBrokerAccountSchema,
  PasswordsBrokerAccountsSchema,
  type PasswordsBrokerAccount,
} from "./password-sign-in-accounts.js";
const PasswordsBrokerAuthorizedDecisionSchema = z.strictObject({
  decision: z.literal("authorized"),
  login: PasswordsBrokerLoginSchema,
});

/** Nothing may be released now; the sign-in has ended, so no transaction remains. */
const PasswordsBrokerUnavailableReasonSchema = z.enum(["passwords-off", "not-set-up", "busy"]);

export const PasswordsBrokerSignInDecisionSchema = z.discriminatedUnion("decision", [
  PasswordsBrokerAuthorizedDecisionSchema,
  z.strictObject({
    accounts: PasswordsBrokerAccountsSchema,
    decision: z.literal("approve"),
  }),
  z.strictObject({
    decision: z.literal("unavailable"),
    reason: PasswordsBrokerUnavailableReasonSchema,
  }),
]);
export type PasswordsBrokerSignInDecision = z.infer<typeof PasswordsBrokerSignInDecisionSchema>;

export const PasswordsBrokerTransactionParamsSchema = z.strictObject({ transactionId: z.uuid() });

export const PasswordsBrokerSignInApproveParamsSchema = z.strictObject({
  permissionVersion: z.literal(6),
  loginId: PasswordsBrokerAccountSchema.shape.id,
  remember: z.boolean(),
  revision: PasswordsBrokerAccountSchema.shape.revision,
  transactionId: z.uuid(),
});
/**
 * `authorized`: authorized (and with `remember`, granted). `approve`: the chosen
 * login changed or is gone, so nothing was released or granted; these are the
 * site's accounts now, which the card offers instead, with `message` (one plain
 * sentence) saying why. `unavailable`: agent sign-ins are off or Passwords is
 * not ready; the sign-in has ended, as a refused request has.
 */
export const PasswordsBrokerSignInApproveResultSchema = z.discriminatedUnion("decision", [
  PasswordsBrokerAuthorizedDecisionSchema,
  z.strictObject({
    accounts: PasswordsBrokerAccountsSchema,
    decision: z.literal("approve"),
    message: z.string().min(1).max(200),
  }),
  z.strictObject({
    decision: z.literal("unavailable"),
    reason: PasswordsBrokerUnavailableReasonSchema.exclude(["busy"]),
  }),
]);
export type PasswordsBrokerSignInApproveResult = z.infer<
  typeof PasswordsBrokerSignInApproveResultSchema
>;

export const PasswordsBrokerSignInReleaseParamsSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    transactionId: z.uuid(),
    field: z.enum(["username", "password", "totp"]),
    kind: z.literal("app"),
  }),
  z.strictObject({
    transactionId: z.uuid(),
    field: z.enum(["username", "password", "totp"]),
    kind: z.literal("browser"),
    origin: PasswordsOriginSchema,
  }),
]);
export type PasswordsBrokerSignInReleaseParams = z.infer<
  typeof PasswordsBrokerSignInReleaseParamsSchema
>;
export const PasswordsBrokerSignInReleaseResultSchema = z.discriminatedUnion("released", [
  z.strictObject({ released: z.literal(true), value: z.string().max(4_096) }),
  z.strictObject({
    released: z.literal(false),
    reason: z.enum(["ended", "revoked", "wrong-site", "no-totp", "passwords-off"]),
  }),
]);
export type PasswordsBrokerSignInReleaseResult = z.infer<
  typeof PasswordsBrokerSignInReleaseResultSchema
>;

export const PasswordsBrokerCardRequestParamsSchema = z.strictObject({
  ...PasswordsBrokerSignInRequestParamsSchema.shape,
  protocolVersion: z.literal(10),
  permissionVersion: z.literal(7),
});
export const PasswordsBrokerCardApproveParamsSchema = z.strictObject({
  transactionId: z.uuid(),
  ...CardApprovalSchema.shape,
});
export const PasswordsBrokerCardReleaseParamsSchema = z.strictObject({
  transactionId: z.uuid(),
  topOrigin: PasswordsOriginSchema,
  frameOrigin: PasswordsOriginSchema,
  field: CardFieldSchema,
});
export const PasswordsBrokerCardRequestResultSchema = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("approve"), cards: CardChoicesSchema }),
  z.strictObject({
    decision: z.literal("unavailable"),
    reason: PasswordsBrokerUnavailableReasonSchema,
  }),
]);
export const PasswordsBrokerCardApproveResultSchema = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("authorized"),
    card: z.strictObject({
      id: z.uuid(),
      revision: CardApprovalSchema.shape.revision,
      ...CardPublicSchema.shape,
    }),
  }),
  z.strictObject({
    decision: z.literal("approve"),
    cards: CardChoicesSchema,
    message: z.string().min(1).max(200),
  }),
  z.strictObject({
    decision: z.literal("unavailable"),
    reason: PasswordsBrokerUnavailableReasonSchema.exclude(["busy"]),
  }),
]);
export const PasswordsBrokerCardReleaseResultSchema = z.discriminatedUnion("released", [
  z.strictObject({ released: z.literal(true), value: z.string().max(4096) }),
  z.strictObject({
    released: z.literal(false),
    reason: z.enum(["ended", "revoked", "wrong-site", "passwords-off", "no-field"]),
  }),
]);

/** A saved login a person may fill on a site, as the broker lists it: never its password. */
export const PasswordsBrokerFillAccountSchema = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  username: z.string().max(1_024),
  label: z.string().min(1).max(200).nullable(),
  hasCode: z.boolean(),
});
export type PasswordsBrokerFillAccount = z.infer<typeof PasswordsBrokerFillAccountSchema>;

/** The logins whose saved websites are within `origin`'s site. Never prompts. */
export const PasswordsBrokerFillAccountsParamsSchema = z.strictObject({
  origin: PasswordsOriginSchema,
});
/** `accounts` is empty unless `fill` is `on`. */
export const PasswordsBrokerFillAccountsResultSchema = z.strictObject({
  fill: z.enum(["on", "off", "not-set-up"]),
  accounts: z.array(PasswordsBrokerFillAccountSchema).max(100),
});

/**
 * Opens a person transaction pinned to the login, its revision and
 * `origin`'s site. `presence` (`here` or `elsewhere`) records where the fill
 * originated for activity logs and wire compatibility. Fields are released
 * with `signin.release` (kind browser) and the transaction ends with
 * `signin.cancel` or at `expiresAt`.
 */
export const PasswordsBrokerFillBeginParamsSchema = z.strictObject({
  transactionId: z.uuid(),
  loginId: z.uuid(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  origin: PasswordsOriginSchema,
  presence: PersonFillPresenceSchema,
});
export const PasswordsBrokerFillBeginResultSchema = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("authorized"),
    expiresAt: z.iso.datetime({ offset: true }),
  }),
  /** The login is gone, changed revision, or is not saved for this site. */
  z.strictObject({ decision: z.literal("changed") }),
  /** The person cancelled or failed the check, or it was withdrawn. */
  z.strictObject({ decision: z.literal("cancelled") }),
  z.strictObject({
    decision: z.literal("unavailable"),
    reason: z.enum(["fill-off", "not-set-up", "busy"]),
  }),
]);

/** The vault's own limits, in UTF-8 bytes. */
const utf8Within = (max: number) => (value: string) =>
  new TextEncoder().encode(value).byteLength <= max;
export const passwordsLoginUsernameMaxBytes = 1_024;
export const passwordsLoginPasswordMaxBytes = 4_096;

/**
 * A login a person just typed into a page on this Mac, held by the broker in
 * memory until `save.commit`, `save.cancel` or `expiresAt`. Never prompts and
 * writes nothing. See docs/passwords.md#saving-for-people.
 */
export const PasswordsBrokerSaveBeginParamsSchema = z.strictObject({
  transactionId: z.uuid(),
  origin: PasswordsOriginSchema,
  username: z.string().min(1).refine(utf8Within(passwordsLoginUsernameMaxBytes)),
  password: z.string().min(1).refine(utf8Within(passwordsLoginPasswordMaxBytes)),
});
/**
 * `offer`: nothing saved for this site has the username, so the person may be
 * asked. `skip` never asks: `saved` (the site already has the username),
 * `off`, `not-set-up`, `unsaveable` (the site rules refuse the origin) or
 * `unavailable` (locked since restart, busy or needing reset).
 */
export const PasswordsBrokerSaveBeginResultSchema = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("offer"),
    expiresAt: z.iso.datetime({ offset: true }),
  }),
  z.strictObject({
    decision: z.literal("skip"),
    reason: z.enum(["saved", "off", "not-set-up", "unsaveable", "unavailable"]),
  }),
]);
/** Adds exactly the held login, once; nothing else is ever changed. */
export const PasswordsBrokerSaveCommitResultSchema = z.discriminatedUnion("saved", [
  z.strictObject({ saved: z.literal(true) }),
  z.strictObject({
    saved: z.literal(false),
    reason: z.enum(["saved", "ended", "off", "unavailable"]),
  }),
]);

/** Each method's parameters, as Electron main sends them. */
export const passwordsBrokerRequests = {
  "card.probe": PasswordsBrokerEmptySchema,
  "card.request": PasswordsBrokerCardRequestParamsSchema,
  "card.approve": PasswordsBrokerCardApproveParamsSchema,
  "card.release": PasswordsBrokerCardReleaseParamsSchema,
  "fill.accounts": PasswordsBrokerFillAccountsParamsSchema,
  "fill.begin": PasswordsBrokerFillBeginParamsSchema,
  hello: PasswordsBrokerHelloParamsSchema,
  "phone.passcode": PasswordsBrokerPhonePasscodeParamsSchema,
  "phone.passcode-refused": PasswordsBrokerPhonePasscodeRefusedParamsSchema,
  "save.begin": PasswordsBrokerSaveBeginParamsSchema,
  "save.commit": PasswordsBrokerTransactionParamsSchema,
  "save.cancel": PasswordsBrokerTransactionParamsSchema,
  "signin.approve": PasswordsBrokerSignInApproveParamsSchema,
  "signin.commit": PasswordsBrokerTransactionParamsSchema,
  "signin.cancel": PasswordsBrokerTransactionParamsSchema,
  "signin.probe": PasswordsBrokerSignInProbeParamsSchema,
  "signin.request": PasswordsBrokerSignInRequestParamsSchema,
  "signin.release": PasswordsBrokerSignInReleaseParamsSchema,
  status: PasswordsBrokerEmptySchema,
  "vault.current": PasswordsBrokerEmptySchema,
  "vault.erase": PasswordsBrokerVaultNameSchema,
  "window.open": PasswordsBrokerWindowOpenParamsSchema,
} as const satisfies Record<PasswordsBrokerMethod, z.ZodType>;

/** Each method's result, as the broker answers it. */
export const passwordsBrokerResults = {
  "card.probe": z.strictObject({ cards: CardAvailabilitySchema }),
  "card.request": PasswordsBrokerCardRequestResultSchema,
  "card.approve": PasswordsBrokerCardApproveResultSchema,
  "card.release": PasswordsBrokerCardReleaseResultSchema,
  "fill.accounts": PasswordsBrokerFillAccountsResultSchema,
  "fill.begin": PasswordsBrokerFillBeginResultSchema,
  hello: PasswordsBrokerHelloResultSchema,
  "phone.passcode": PasswordsBrokerPhonePasscodeResultSchema,
  "phone.passcode-refused": PasswordsBrokerEmptySchema,
  "save.begin": PasswordsBrokerSaveBeginResultSchema,
  "save.commit": PasswordsBrokerSaveCommitResultSchema,
  "save.cancel": PasswordsBrokerEmptySchema,
  "signin.approve": PasswordsBrokerSignInApproveResultSchema,
  "signin.commit": z.strictObject({ committed: z.boolean() }),
  "signin.cancel": PasswordsBrokerEmptySchema,
  "signin.probe": PasswordsBrokerSignInProbeResultSchema,
  "signin.request": PasswordsBrokerSignInDecisionSchema,
  "signin.release": PasswordsBrokerSignInReleaseResultSchema,
  status: PasswordsBrokerStatusSchema,
  "vault.current": PasswordsBrokerVaultNameSchema,
  "vault.erase": PasswordsBrokerEmptySchema,
  "window.open": PasswordsBrokerEmptySchema,
} as const satisfies Record<PasswordsBrokerMethod, z.ZodType>;

export const PasswordsBrokerStatusChangedEventSchema = z.strictObject({
  event: z.literal("status.changed"),
  params: PasswordsBrokerStatusSchema,
});
