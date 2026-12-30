import type { NativeWindowTarget, PhoneScreenEnrollment } from "@opensteer/protocol";
import { runnerRefused } from "../company/company-limits.js";
import { computerRunnerGrant, serviceRunnerGrant } from "./runner-enrollment-grant.js";
import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { RunnerId, UserId } from "@opensteer/core";
import {
  mainComputerDefaultName,
  notAllowedByCompany,
  OpensteerError,
  RunnerIdSchema,
} from "@opensteer/core";
import {
  phoneRunnerGrant,
  personalComputerGrant,
  runnerAdvertisesItsEnvironmentBinding,
  runnerIdentityRevokedReason,
  type OpensteerStore,
  type RunnerEnrollmentScreenSetup,
} from "@opensteer/database";
import { runnerIdentityRevokedMessage, type RunnerIdentity } from "@opensteer/orchestration";
import {
  advertisedRunnerModules,
  heardDescriptor,
  homeBrowserEnrollmentPrefix,
  lendsOnlyItsBrowser,
  runnerDescriptorProfileRefusal,
  DisplayDataTicketClaimsSchema,
  displayDataTicketTtlMs,
  type DisplayDataTicketClaims,
  type DisplayStreamId,
  RunnerAuxiliaryChallengeSchema,
  RunnerAuxiliaryTicketClaimsSchema,
  RunnerChallengeIdSchema,
  RunnerChallengeSchema,
  runEventsCapability,
  runEventsVersion,
  runEventsUpdateReason,
  runnerProofFormatVersion,
  runnerProofFormatUpdateReason,
  RunnerDescriptorSchema,
  RunnerWireProofSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  runnerEnvironmentIds,
  ShellDataTicketClaimsSchema,
  type RunnerAuxiliaryChallenge,
  type RunnerAuxiliaryFrameFence,
  type RunnerAuxiliaryModule,
  type RunnerAuxiliaryTicketClaims,
  type RunnerChallenge,
  type RunnerModuleName,
  type RunnerProof,
  type RunnerUpdateProof,
  type RunnerWireProof,
  type ShellDataTicketClaims,
  type ShellSessionId,
} from "@opensteer/protocol";
import {
  MediaUplinkTicketClaimsSchema,
  mediaUplinkTicketTtlMs,
  type MediaUplinkTicketClaims,
} from "@opensteer/protocol/browser-relay";
import { z } from "zod";
import {
  canonicalRunnerPublicKeyPem,
  hashRunnerEnrollmentToken,
  normalizeRunnerEd25519PublicKey,
  runnerPublicKeyFingerprint,
  verifyRunnerAuthenticationSignature,
  verifyRunnerAuxiliarySignature,
  verifyRunnerEnrollmentSignature,
} from "@opensteer/runner-auth";
import { maximumProofTimestampWindowMs } from "@opensteer/shared/proof";

const defaultChallengeLifetimeMs = 15_000;
const auxiliaryTicketType = "opensteer-runner-auxiliary+jwt";
const defaultAuxiliaryTicketLifetimeMs = 60_000;
/**
 * A distinct JWT type for the shell data socket, even though one key signs
 * both. The two credentials admit different things — an auxiliary ticket opens
 * a control stream, a data ticket pairs one already-reserved session — so
 * neither may ever be read as the other.
 */
const shellDataTicketType = "opensteer-shell-data+jwt";
const shellDataTicketLifetimeMs = 30_000;

/** The same issuance fingerprint also identifies owner-approved workspace enrollments. */
export function runnerEnrollmentIssuance(input: {
  readonly allowedModules: readonly RunnerModuleName[];
  readonly createdBy: UserId | null;
  readonly idempotencyKey: string;
  readonly lifetimeSeconds: number;
  readonly name: string;
  readonly purpose: "initial-main" | "iphone" | "phone" | "standard";
  readonly runnerKind: "main" | "local" | "managed";
  readonly ephemeral?: boolean;
  /** Android screen control, as asked. */
  readonly screen?: PhoneScreenEnrollment;
}) {
  const screen = input.screen;
  const issuanceTranscript = Buffer.from(
    JSON.stringify([
      "opensteer-runner-enrollment-issuance-v2",
      "allowedModules",
      [...input.allowedModules].sort(),
      "createdBy",
      input.createdBy,
      "idempotencyKey",
      input.idempotencyKey,
      "purpose",
      input.purpose,
      "runnerKind",
      input.runnerKind,
      "lifetimeSeconds",
      input.lifetimeSeconds,
      "name",
      input.name,
      // Named only for a temporary computer, so every permanent enrollment's transcript (and
      // the fingerprint its replays are checked against) is what it always was, and a replay
      // asking for the other lifecycle is a different request.
      ...(input.ephemeral ? ["ephemeral", true] : []),
      // Likewise only for Android screen control: what was asked, not the phone it resolved to,
      // so a retry replays it once its proof is stale or its helper has made the phone.
      ...(screen
        ? [
            "screen",
            [
              screen.target.kind,
              screen.target.kind === "phone" ? screen.target.deviceId : null,
              screen.access,
              screen.identityHash ?? null,
              screen.proof?.runnerId ?? null,
            ],
          ]
        : []),
    ]),
    "utf8",
  );
  const requestFingerprint = `sha256:${createHash("sha256")
    .update(issuanceTranscript)
    .digest("base64url")}`;
  return { issuanceTranscript, requestFingerprint };
}

const advertisedToComputers = {
  runEventsVersion,
  usageWindowProviderIds: true,
  harnessCatalogReconciled: true,
  harnessCatalogV2: true,
  catalogSignInAge: true,
  taskWork: true,
  keptServices: true,
  harnessDriverUpdates: true,
  // Kept for 0.1.808: tells a Runner of this tree it may send `confirmed`. Removal order: this
  // goes last, once no supported Runner keeps the gate that drops `confirmed` without it
  // (`module-handler.ts` `#send`); dropped earlier, those would stop confirming closes and
  // every session would end unknown.
  mcpClosedConfirmed: true,
} as const;

export class RunnerAuthenticator {
  readonly #challengeLifetimeMs: number;
  readonly #issuancePrivateKey: KeyObject;
  readonly #issuancePublicKey: KeyObject;
  readonly #auxiliaryTicketLifetimeMs: number;
  /**
   * Every auxiliary nonce this Host has already honored, kept until the ticket
   * that carried it could no longer be valid anyway. A ticket is one use: the
   * proof beside it stops a stranger replaying one, and this stops the Runner
   * itself opening a second stream on a credential meant for one.
   */
  readonly #consumedAuxiliaryNonces = new Map<string, number>();
  /** Data-ticket nonces are isolated by audience. */
  readonly #consumedDisplayDataNonces = new Map<string, number>();
  readonly #consumedMediaUplinkNonces = new Map<string, number>();
  readonly #consumedShellDataNonces = new Map<string, number>();
  readonly #now: () => number;
  readonly #temporaryRunnerAdmitted:
    ((runnerId: RunnerId, connectionGeneration: number) => void) | undefined;
  readonly #store: Pick<
    OpensteerStore,
    | "authenticateRunnerConnection"
    | "company"
    | "createRunnerEnrollment"
    | "ensureHomeBrowserEnrollment"
    | "enrollRunnerConnection"
    | "runnerForAuthentication"
  >;

  constructor(options: {
    readonly auxiliaryTicketLifetimeMs?: number;
    readonly challengeLifetimeMs?: number;
    readonly issuancePrivateKey: KeyObject;
    readonly now?: () => number;
    /**
     * Told each time a temporary computer is admitted, enrolling or coming back, so the Home knows
     * it is temporary without a read of its own while it is connected.
     */
    readonly temporaryRunnerAdmitted?: (runnerId: RunnerId, connectionGeneration: number) => void;
    readonly store: Pick<
      OpensteerStore,
      | "authenticateRunnerConnection"
      | "company"
      | "createRunnerEnrollment"
      | "ensureHomeBrowserEnrollment"
      | "enrollRunnerConnection"
      | "runnerForAuthentication"
    >;
  }) {
    this.#challengeLifetimeMs = options.challengeLifetimeMs ?? defaultChallengeLifetimeMs;
    if (
      this.#challengeLifetimeMs < 1 ||
      this.#challengeLifetimeMs > maximumProofTimestampWindowMs
    ) {
      throw new Error("Runner challenge lifetime must be between 1ms and 30 seconds");
    }
    if (
      options.issuancePrivateKey.type !== "private" ||
      options.issuancePrivateKey.asymmetricKeyType !== "ed25519"
    ) {
      throw new TypeError("Runner enrollment issuance key must be an Ed25519 private key");
    }
    this.#issuancePrivateKey = options.issuancePrivateKey;
    this.#issuancePublicKey = createPublicKey(options.issuancePrivateKey);
    this.#auxiliaryTicketLifetimeMs =
      options.auxiliaryTicketLifetimeMs ?? defaultAuxiliaryTicketLifetimeMs;
    if (this.#auxiliaryTicketLifetimeMs < 1_000 || this.#auxiliaryTicketLifetimeMs > 300_000) {
      throw new Error("Runner auxiliary ticket lifetime must be from 1 through 300 seconds");
    }
    this.#now = options.now ?? Date.now;
    this.#temporaryRunnerAdmitted = options.temporaryRunnerAdmitted;
    this.#store = options.store;
  }

  async createEnrollment(input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly access?: import("@opensteer/protocol").DeviceInitialAccess;
    readonly preparedIdentity?: import("@opensteer/protocol").DevicePreparedIdentity;
    readonly createdBy: UserId;
    readonly idempotencyKey: string;
    readonly lifetimeSeconds: number;
    readonly name: string;
    readonly runnerKind: "local" | "managed";
    /** A temporary computer: it exists only while it is connected. */
    readonly ephemeral?: boolean;
  }): Promise<{
    readonly enrollmentId: string;
    readonly expiresAt: string;
    readonly token: string;
  }> {
    return this.#createEnrollment({
      ...input,
      purpose: "standard",
    });
  }

  /**
   * A phone's one-use enrollment, owned by the person minting it.
   * Its browser and integrations grant covers Android's screen or the iPhone's
   * data apps, without the computer reach preset. The issuance purpose isolates
   * iPhone mint retries from Android's existing transcript. With `screen` (Android screen control:
   * what was asked, and the phone it resolved to) the helper redeeming it becomes that phone's
   * screen; a replay answers with the phone stored when it was first minted.
   */
  async createPhoneEnrollment(input: {
    readonly access?: import("@opensteer/protocol").DeviceInitialAccess;
    readonly preparedIdentity?: import("@opensteer/protocol").DevicePreparedIdentity;
    readonly createdBy: UserId;
    readonly idempotencyKey: string;
    readonly lifetimeSeconds: number;
    readonly name: string;
    readonly profile?: "iphone";
    readonly screen?: {
      readonly request: PhoneScreenEnrollment;
      readonly setup: RunnerEnrollmentScreenSetup;
    };
  }): Promise<{
    readonly enrollmentId: string;
    readonly expiresAt: string;
    readonly screenSetup: RunnerEnrollmentScreenSetup | null;
    readonly token: string;
  }> {
    if (input.profile && input.screen)
      throw new OpensteerError({
        code: "bad_request",
        message: "Screen control is set up only for an Android phone.",
      });
    return this.#createEnrollment({
      ...input,
      // Keep the signed issuance intent stable for enrollments minted before browser support.
      allowedModules: ["integrations"],
      purpose: input.profile === "iphone" ? "iphone" : "phone",
      runnerKind: "local",
    });
  }

  /**
   * A Main Runner is owned by the deployment, so `createdBy` is audit metadata
   * rather than ownership. A Host provisioning its own co-located Main Runner at
   * startup has no user to record and passes null.
   */
  async createInitialMainEnrollment(input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly createdBy: UserId | null;
    readonly idempotencyKey: string;
    readonly lifetimeSeconds: number;
  }): Promise<{
    readonly enrollmentId: string;
    readonly expiresAt: string;
    readonly token: string;
  }> {
    return this.#createEnrollment({
      ...input,
      mainEnrollmentPurpose: "initial",
      name: mainComputerDefaultName,
      purpose: "initial-main",
      runnerKind: "main",
    });
  }

  /**
   * The enrollment of a main computer that is a machine of its own, once its owner's Account
   * confirmed that machine: the first, or another in the place of the present one, whose id it
   * then takes (`runnerId`).
   */
  async createConfirmedMainEnrollment(input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly createdBy: UserId;
    readonly idempotencyKey: string;
    readonly lifetimeSeconds: number;
  }): Promise<{
    readonly enrollmentId: string;
    readonly expiresAt: string;
    readonly token: string;
    readonly runnerId?: RunnerId;
  }> {
    const {
      screenSetup: _none,
      replacesRunnerId,
      ...grant
    } = await this.#createEnrollment({
      ...input,
      mainEnrollmentPurpose: "replacement",
      name: mainComputerDefaultName,
      purpose: "initial-main",
      runnerKind: "main",
    });
    return { ...grant, ...(replacesRunnerId ? { runnerId: replacesRunnerId } : {}) };
  }

  /**
   * Records a one-use enrollment the operator supplied for a computer it will
   * start itself, such as a browser or messaging service. The token is the
   * caller's, so this only writes the grant it belongs to; a replay with the
   * same key and token is the same enrollment, and one with different modules
   * is refused as a different request.
   */
  async ensureConfiguredDeploymentEnrollment(input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly idempotencyKey: string;
    readonly lifetimeSeconds: number;
    readonly name: string;
    readonly token: string;
  }): Promise<void> {
    this.#assertConfiguredToken(input);
    await this.#store.createRunnerEnrollment({
      allowedModules: serviceRunnerGrant(input.allowedModules),
      configuredInitial: true,
      createdBy: null,
      expiresAt: new Date(this.#now() + input.lifetimeSeconds * 1_000),
      id: `ren_${randomUUID()}`,
      idempotencyKey: input.idempotencyKey,
      name: input.name,
      requestFingerprint: configuredEnrollmentFingerprint(input),
      runnerKind: "managed",
      tokenHash: hashRunnerEnrollmentToken(input.token),
    });
  }

  /**
   * The browser that runs beside a Cloud Computer's Home, from the token configured for both: a
   * device of the owner's that lends its browser and can do nothing else (`homeBrowserGrant`).
   * Answers whether it has come in already.
   */
  async ensureConfiguredBrowserEnrollment(input: {
    readonly ownerId: UserId;
    readonly token: string;
  }): Promise<{ readonly living: boolean }> {
    const lifetimeSeconds = 7 * 24 * 60 * 60;
    this.#assertConfiguredToken({ lifetimeSeconds, token: input.token });
    const tokenHash = hashRunnerEnrollmentToken(input.token);
    const idempotencyKey = `${homeBrowserEnrollmentPrefix}${tokenHash}`;
    return this.#store.ensureHomeBrowserEnrollment({
      // The person bought it for their agents too; every switch stays theirs in Devices.
      initialAccess: {
        use: true,
        browser: true,
        apps: false,
        files: false,
        commands: false,
        agents: false,
      },
      createdBy: input.ownerId,
      expiresAt: new Date(this.#now() + lifetimeSeconds * 1_000),
      id: `ren_${randomUUID()}`,
      idempotencyKey,
      name: "Cloud Browser",
      requestFingerprint: configuredEnrollmentFingerprint({ idempotencyKey, token: input.token }),
      tokenHash,
    });
  }

  /**
   * A networked Home's colocated Main Runner, from the token its operator
   * configured beside the Host: the grant `/v1/local-bootstrap` gives a
   * desktop. A restart with the same token replays it; a different token is
   * refused as a different request.
   */
  async ensureConfiguredMainEnrollment(token: string): Promise<void> {
    const input = {
      idempotencyKey: "deployment-configured-main-runner",
      lifetimeSeconds: 7 * 24 * 60 * 60,
      token,
    };
    this.#assertConfiguredToken(input);
    const requested: readonly RunnerModuleName[] = ["agents", "browser"];
    await this.#store.createRunnerEnrollment({
      allowedModules: computerRunnerGrant(requested),
      configuredInitial: true,
      createdBy: null,
      expiresAt: new Date(this.#now() + input.lifetimeSeconds * 1_000),
      id: `ren_${randomUUID()}`,
      idempotencyKey: input.idempotencyKey,
      issuanceModules: serviceRunnerGrant(requested),
      mainEnrollmentPurpose: "initial",
      name: mainComputerDefaultName,
      requestFingerprint: configuredEnrollmentFingerprint(input),
      runnerKind: "main",
      tokenHash: hashRunnerEnrollmentToken(token),
    });
  }

  #assertConfiguredToken(input: {
    readonly lifetimeSeconds: number;
    readonly token: string;
  }): void {
    if (input.token.length < 32 || input.token.length > 4_096) {
      throw new Error("A configured Runner enrollment token is invalid");
    }
    if (
      !Number.isSafeInteger(input.lifetimeSeconds) ||
      input.lifetimeSeconds < 60 ||
      input.lifetimeSeconds > 7 * 24 * 60 * 60
    ) {
      throw new Error("Runner enrollment lifetime must be between 60 seconds and seven days");
    }
  }

  async #createEnrollment(input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly access?: import("@opensteer/protocol").DeviceInitialAccess;
    readonly preparedIdentity?: import("@opensteer/protocol").DevicePreparedIdentity;
    readonly createdBy: UserId | null;
    readonly idempotencyKey: string;
    readonly lifetimeSeconds: number;
    readonly mainEnrollmentPurpose?: "initial" | "replacement";
    readonly name: string;
    /**
     * Deliberately absent from the issuance transcript below: the transcript is
     * the enrollment token's signed content and every enrollment already issued
     * replays against the fingerprint derived from it. Adding a field would
     * change that fingerprint and refuse every Runner already attached.
     */
    readonly ownerUserId?: UserId;
    readonly purpose: "initial-main" | "iphone" | "phone" | "standard";
    readonly runnerKind: "main" | "local" | "managed";
    readonly ephemeral?: boolean;
    readonly screen?: {
      readonly request: PhoneScreenEnrollment;
      readonly setup: RunnerEnrollmentScreenSetup;
    };
  }): Promise<{
    readonly enrollmentId: string;
    readonly expiresAt: string;
    readonly replacesRunnerId?: RunnerId;
    readonly screenSetup: RunnerEnrollmentScreenSetup | null;
    readonly token: string;
  }> {
    if (
      !Number.isSafeInteger(input.lifetimeSeconds) ||
      input.lifetimeSeconds < 60 ||
      input.lifetimeSeconds > 24 * 60 * 60
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Runner enrollment lifetime must be between 60 seconds and 24 hours",
      });
    }
    if (!/^[\x21-\x7e]{1,255}$/.test(input.idempotencyKey)) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Runner enrollment idempotency key is invalid",
      });
    }
    const { screen, ...issuance } = input;
    const { issuanceTranscript, requestFingerprint } = runnerEnrollmentIssuance({
      ...issuance,
      ...(screen ? { screen: screen.request } : {}),
    });
    const token = sign(null, issuanceTranscript, this.#issuancePrivateKey).toString("base64url");
    const expiresAt = new Date(this.#now() + input.lifetimeSeconds * 1_000);
    const enrollment = await this.#store.createRunnerEnrollment({
      issuanceModules:
        input.purpose === "phone" || input.purpose === "iphone"
          ? ["integrations"]
          : serviceRunnerGrant(input.allowedModules),
      allowedModules:
        input.purpose === "phone" || input.purpose === "iphone"
          ? phoneRunnerGrant
          : input.runnerKind === "local"
            ? personalComputerGrant
            : computerRunnerGrant(input.allowedModules),
      ...(input.access ? { initialAccess: input.access } : {}),
      ...(input.preparedIdentity ? { preparedIdentity: input.preparedIdentity } : {}),
      createdBy: input.createdBy,
      ...(input.purpose === "iphone" ? { deviceProfile: "iphone" as const } : {}),
      ...(screen ? { deviceProfile: "android-screen" as const, screenSetup: screen.setup } : {}),
      expiresAt,
      id: `ren_${randomUUID()}`,
      idempotencyKey: input.idempotencyKey,
      name: input.name,
      ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
      requestFingerprint,
      ...(input.mainEnrollmentPurpose
        ? { mainEnrollmentPurpose: input.mainEnrollmentPurpose }
        : {}),
      runnerKind: input.runnerKind,
      ...(input.ephemeral ? { ephemeral: true } : {}),
      tokenHash: hashRunnerEnrollmentToken(token),
    });
    return {
      enrollmentId: enrollment.id,
      expiresAt: enrollment.expiresAt.toISOString(),
      ...(enrollment.replacesRunnerId ? { replacesRunnerId: enrollment.replacesRunnerId } : {}),
      screenSetup: enrollment.screenSetup,
      token,
    };
  }

  /** Released phone apps refuse any challenge field they do not know. */
  issueChallenge(client: "computer" | "phone" = "computer"): RunnerChallenge {
    return RunnerChallengeSchema.parse({
      challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
      expiresAt: new Date(this.#now() + this.#challengeLifetimeMs).toISOString(),
      hostSessionId: randomBytes(24).toString("base64url"),
      nonce: randomBytes(32).toString("base64url"),
      type: "host.challenge",
      proofFormatVersion: runnerProofFormatVersion,
      ...(client === "phone" ? {} : advertisedToComputers),
    });
  }

  /** Authenticate the raw JSON before a domain reader can strip or normalize anything. */
  async verifyProof(
    challenge: RunnerChallenge,
    wireProof: RunnerWireProof,
    remote = false,
  ): Promise<RunnerProof> {
    const proof = RunnerWireProofSchema.parse(wireProof);
    this.#checkProofFormat(challenge, proof);
    if (proof.challengeId !== challenge.challengeId) throw authenticationFailed();
    if (proof.type === "runner.enroll") {
      if (
        !verifyRunnerEnrollmentSignature(proof.publicKeyPem, { ...proof, challenge }, this.#now())
      )
        throw authenticationFailed();
    } else await this.#verifyEnrolledProof(challenge, proof, remote);
    const descriptor = RunnerDescriptorSchema.parse(proof.descriptor);
    if (descriptor.modules.agents && !descriptor.capabilities.includes(runEventsCapability))
      throw new OpensteerError({
        code: "forbidden",
        reason: "run-events-version-mismatch",
        message: runEventsUpdateReason,
      });
    return { ...proof, proofFormatVersion: runnerProofFormatVersion, descriptor };
  }

  #checkProofFormat(challenge: RunnerChallenge, proof: RunnerWireProof): void {
    if (
      challenge.proofFormatVersion !== runnerProofFormatVersion ||
      proof.proofFormatVersion !== runnerProofFormatVersion
    )
      throw new OpensteerError({
        code: "forbidden",
        reason: "runner-proof-format-mismatch",
        message: runnerProofFormatUpdateReason,
      });
  }

  /**
   * `remote`: the proof did not come straight from a program on this Home's own computer. The Home's
   * own browser is only taken from there, so its key and its token are worth nothing elsewhere.
   */
  async authenticate(
    challenge: RunnerChallenge,
    wireProof: RunnerWireProof,
    remote = false,
  ): Promise<RunnerIdentity> {
    const proof = await this.verifyProof(challenge, wireProof, remote);
    // It keeps its place, asks again by itself and is let in when the limit goes.
    const refused = runnerRefused(this.#store.company.policy, proof.descriptor.runnerKind);
    if (refused) throw notAllowedByCompany(refused);
    const record =
      proof.type === "runner.enroll"
        ? await this.#enroll(proof, remote)
        : await this.#authenticate(proof);
    if (record.ephemeral)
      this.#temporaryRunnerAdmitted?.(record.runnerId, record.connectionGeneration);
    const descriptor = heardDescriptor(proof.descriptor, record.allowedModules);
    const fence = {
      bootId: descriptor.bootId,
      connectionGeneration: record.connectionGeneration,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      runnerId: descriptor.runnerId,
    };
    return {
      ...descriptor,
      ...fence,
      allowedModules: record.allowedModules,
      environmentIds: runnerEnvironmentIds(descriptor),
      fence,
      // Carried out of the admission transaction rather than read again here:
      // the point of the fence is the generation that transaction saw.
      personalRemoteAccessGeneration: record.personalRemoteAccessGeneration,
    };
  }

  /**
   * Proves an existing identity without admitting it or consuming an enrollment. The Home's own
   * browser is updated with the Home: nothing it says makes it a phone, or a computer to update.
   */
  async authenticateUpdateRefusal(challenge: RunnerChallenge, proof: RunnerUpdateProof) {
    const runner = await this.#verifyEnrolledProof(challenge, proof, true);
    return { runnerId: runner.runnerId, connectionGeneration: runner.connectionGeneration };
  }

  /**
   * Mints the one-use credential a Runner presents on a new auxiliary socket.
   * It names the exact primary connection that asked, so it cannot be carried
   * across a reconnect, and it is signed rather than random so the Host need
   * not remember every outstanding ticket to recognise one.
   */
  issueAuxiliaryTicket(
    identity: RunnerIdentity,
    module: RunnerAuxiliaryModule,
  ): { readonly expiresAt: string; readonly ticket: string } {
    if (!identity.allowedModules.includes(module)) {
      throw new OpensteerError({
        code: "forbidden",
        message: `Runner enrollment does not allow the ${module} module`,
      });
    }
    if (identity.modules[module] === undefined) {
      throw new OpensteerError({
        code: "forbidden",
        message: `Runner does not advertise the ${module} module`,
      });
    }
    const issuedAt = this.#now();
    const claims: RunnerAuxiliaryTicketClaims = RunnerAuxiliaryTicketClaimsSchema.parse({
      audience: "opensteer-runner-auxiliary",
      bootId: identity.bootId,
      connectionGeneration: identity.connectionGeneration,
      connectionId: identity.connectionId,
      expiresAt: new Date(issuedAt + this.#auxiliaryTicketLifetimeMs).toISOString(),
      issuedAt: new Date(issuedAt).toISOString(),
      module,
      nonce: randomBytes(32).toString("base64url"),
      runnerId: identity.runnerId,
    });
    return { expiresAt: claims.expiresAt, ticket: this.#signTicket(auxiliaryTicketType, claims) };
  }

  #signTicket(type: string, claims: unknown): string {
    const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: type }), "utf8").toString(
      "base64url",
    );
    const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const signingInput = `${header}.${payload}`;
    const signature = sign(null, Buffer.from(signingInput, "ascii"), this.#issuancePrivateKey);
    return `${signingInput}.${signature.toString("base64url")}`;
  }

  /**
   * Mints the one-use credential the target presents on a session's data
   * socket.
   *
   * It names the whole auxiliary fence of the `shell` stream that was asked to
   * serve the session, not merely the Runner: the socket that comes back is
   * checked against that one stream, so a ticket cannot pair a session with a
   * stream admitted after a reconnect, and cannot survive a new Host epoch.
   */
  issueShellDataTicket(input: {
    readonly fence: RunnerAuxiliaryFrameFence;
    readonly sessionId: ShellSessionId;
  }): { readonly claims: ShellDataTicketClaims; readonly ticket: string } {
    if (input.fence.module !== "shell") {
      throw new OpensteerError({
        code: "forbidden",
        message: "A shell data ticket names only the shell module",
      });
    }
    const issuedAt = this.#now();
    const claims = ShellDataTicketClaimsSchema.parse({
      ...input.fence,
      audience: "opensteer-shell-data",
      expiresAt: new Date(issuedAt + shellDataTicketLifetimeMs).toISOString(),
      issuedAt: new Date(issuedAt).toISOString(),
      module: "shell",
      nonce: randomBytes(32).toString("base64url"),
      sessionId: input.sessionId,
      type: "opensteer.shell.data-ticket",
    });
    return { claims, ticket: this.#signTicket(shellDataTicketType, claims) };
  }

  /**
   * Reads a data ticket and burns its nonce, so the first socket to present it
   * is the only one that ever can. Everything else the ticket asserts — that
   * the stream is still the one named, that the session is still pending — is
   * the session's own to check, because only it knows.
   */
  verifyShellDataTicket(ticket: string): ShellDataTicketClaims {
    const claims = this.#readSignedTicket(ticket, shellDataTicketType, ShellDataTicketClaimsSchema);
    this.#consumeNonce(this.#consumedShellDataNonces, claims.nonce, claims.expiresAt);
    return claims;
  }

  issueDisplayDataTicket(input: {
    readonly fence: RunnerAuxiliaryFrameFence;
    readonly display: "main";
    readonly target?: NativeWindowTarget;
    readonly streamId: DisplayStreamId;
  }): { readonly claims: DisplayDataTicketClaims; readonly ticket: string } {
    if (input.fence.module !== "integrations") {
      throw new OpensteerError({
        code: "forbidden",
        message: "A display ticket names only integrations",
      });
    }
    const issuedAt = this.#now();
    const claims = DisplayDataTicketClaimsSchema.parse({
      ...input.fence,
      audience: "opensteer-display-data",
      type: "opensteer.display.data-ticket",
      issuedAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + displayDataTicketTtlMs).toISOString(),
      nonce: randomBytes(32).toString("base64url"),
      display: input.display,
      ...(input.target ? { target: input.target } : {}),
      streamId: input.streamId,
    });
    return { claims, ticket: this.#signTicket("opensteer-display-data+jwt", claims) };
  }

  verifyDisplayDataTicket(ticket: string): DisplayDataTicketClaims {
    const claims = this.#readSignedTicket(
      ticket,
      "opensteer-display-data+jwt",
      DisplayDataTicketClaimsSchema,
    );
    this.#consumeNonce(this.#consumedDisplayDataNonces, claims.nonce, claims.expiresAt);
    return claims;
  }

  issueMediaUplinkTicket(fence: RunnerAuxiliaryFrameFence): {
    readonly claims: MediaUplinkTicketClaims;
    readonly ticket: string;
  } {
    const issuedAt = this.#now();
    const claims = MediaUplinkTicketClaimsSchema.parse({
      ...fence,
      audience: "opensteer-media-uplink",
      type: "opensteer.media.uplink-ticket",
      issuedAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + mediaUplinkTicketTtlMs).toISOString(),
      nonce: randomBytes(32).toString("base64url"),
    });
    return { claims, ticket: this.#signTicket("opensteer-media-uplink+jwt", claims) };
  }

  verifyMediaUplinkTicket(ticket: string): MediaUplinkTicketClaims {
    const claims = this.#readSignedTicket(
      ticket,
      "opensteer-media-uplink+jwt",
      MediaUplinkTicketClaimsSchema,
    );
    this.#consumeNonce(this.#consumedMediaUplinkNonces, claims.nonce, claims.expiresAt);
    return claims;
  }

  issueAuxiliaryChallenge(module: RunnerAuxiliaryModule): RunnerAuxiliaryChallenge {
    return RunnerAuxiliaryChallengeSchema.parse({
      challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
      expiresAt: new Date(this.#now() + this.#challengeLifetimeMs).toISOString(),
      hostSessionId: randomBytes(24).toString("base64url"),
      module,
      nonce: randomBytes(32).toString("base64url"),
      type: "host.auxiliary.challenge",
    });
  }

  /**
   * Admits an auxiliary socket. The ticket alone is a bearer value, so the
   * holder also signs this socket's fresh challenge together with the ticket's
   * digest using the Runner's own key — and the nonce is burned, so the same
   * ticket cannot open a second stream. `remote` is as in `authenticate`.
   */
  async verifyAuxiliary(
    challenge: RunnerAuxiliaryChallenge,
    proof: {
      readonly bootId: RunnerIdentity["bootId"];
      readonly challengeId: RunnerChallenge["challengeId"];
      readonly module: RunnerAuxiliaryModule;
      readonly runnerId: RunnerIdentity["runnerId"];
      readonly signature: string;
      readonly ticket: string;
    },
    remote = false,
  ): Promise<RunnerAuxiliaryTicketClaims> {
    if (proof.challengeId !== challenge.challengeId || proof.module !== challenge.module) {
      throw authenticationFailed();
    }
    const claims = this.#readAuxiliaryTicket(proof.ticket);
    if (
      claims.runnerId !== proof.runnerId ||
      claims.bootId !== proof.bootId ||
      claims.module !== proof.module
    ) {
      throw authenticationFailed();
    }
    const runner = await this.#store.runnerForAuthentication(claims.runnerId);
    if (
      !runner ||
      runner.revokedAt ||
      (remote && lendsOnlyItsBrowser(runner.allowedModules)) ||
      runner.connectionGeneration !== claims.connectionGeneration ||
      !runner.allowedModules.includes(claims.module)
    ) {
      throw authenticationFailed();
    }
    if (
      !verifyRunnerAuxiliarySignature(
        normalizeRunnerEd25519PublicKey(runner.publicKeyPem),
        {
          bootId: proof.bootId,
          challenge,
          module: proof.module,
          runnerId: proof.runnerId,
          signature: proof.signature,
          ticket: proof.ticket,
        },
        this.#now(),
      )
    ) {
      throw authenticationFailed();
    }
    this.#consumeAuxiliaryNonce(claims);
    return claims;
  }

  #readAuxiliaryTicket(ticket: string): RunnerAuxiliaryTicketClaims {
    return this.#readSignedTicket(ticket, auxiliaryTicketType, RunnerAuxiliaryTicketClaimsSchema);
  }

  #readSignedTicket<Claims extends { readonly expiresAt: string }>(
    ticket: string,
    type: string,
    schema: z.ZodType<Claims>,
  ): Claims {
    const parts = ticket.split(".");
    const [header, payload, signature] = parts;
    if (parts.length !== 3 || !header || !payload || !signature) throw authenticationFailed();
    if (
      !verify(
        null,
        Buffer.from(`${header}.${payload}`, "ascii"),
        this.#issuancePublicKey,
        Buffer.from(signature, "base64url"),
      )
    ) {
      throw authenticationFailed();
    }
    let decodedHeader: unknown;
    let decodedPayload: unknown;
    try {
      decodedHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
      decodedPayload = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      throw authenticationFailed();
    }
    if (
      typeof decodedHeader !== "object" ||
      decodedHeader === null ||
      (decodedHeader as { readonly typ?: unknown }).typ !== type
    ) {
      throw authenticationFailed();
    }
    const claims = schema.safeParse(decodedPayload);
    if (!claims.success) throw authenticationFailed();
    if (Date.parse(claims.data.expiresAt) <= this.#now()) throw authenticationFailed();
    return claims.data;
  }

  #consumeAuxiliaryNonce(claims: RunnerAuxiliaryTicketClaims): void {
    this.#consumeNonce(this.#consumedAuxiliaryNonces, claims.nonce, claims.expiresAt);
  }

  #consumeNonce(burned: Map<string, number>, nonce: string, expiresAt: string): void {
    const now = this.#now();
    for (const [seen, expiry] of burned) {
      if (expiry <= now) burned.delete(seen);
    }
    if (burned.has(nonce)) {
      throw new OpensteerError({ code: "forbidden", message: "That ticket was already used" });
    }
    burned.set(nonce, Date.parse(expiresAt));
  }

  async #enroll(proof: Extract<RunnerProof, { readonly type: "runner.enroll" }>, remote: boolean) {
    const publicKey = normalizeRunnerEd25519PublicKey(proof.publicKeyPem);
    const enrollmentTokenHash = hashRunnerEnrollmentToken(proof.credential.enrollmentToken);
    const connection = await this.#store.enrollRunnerConnection({
      descriptor: proof.descriptor,
      enrollmentTokenHash,
      publicKeyFingerprint: runnerPublicKeyFingerprint(publicKey),
      publicKeyPem: canonicalRunnerPublicKeyPem(publicKey),
      ...(remote ? { remote } : {}),
    });
    return connection;
  }

  async #authenticate(proof: Extract<RunnerProof, { readonly type: "runner.authenticate" }>) {
    const runner = await this.#store.runnerForAuthentication(proof.descriptor.runnerId);
    if (
      !runner ||
      runner.runnerKind !== proof.descriptor.runnerKind ||
      !runnerAdvertisesItsEnvironmentBinding(
        runner.environmentIds,
        runnerEnvironmentIds(proof.descriptor),
      )
    )
      throw authenticationFailed();
    const profileRefusal = runnerDescriptorProfileRefusal(runner.deviceProfile, proof.descriptor);
    if (profileRefusal) throw new OpensteerError({ code: "forbidden", ...profileRefusal });
    // The grant is enforced on every reconnect, not merely at enrollment: a
    // Runner that could add a module later would widen its own authority.
    const refused = advertisedRunnerModules(proof.descriptor.modules).filter(
      (module) => !runner.allowedModules.includes(module),
    );
    if (refused.length > 0) {
      throw new OpensteerError({
        code: "forbidden",
        message: `Runner enrollment does not allow the ${refused.sort().join(", ")} module`,
      });
    }
    return this.#store.authenticateRunnerConnection(proof.descriptor);
  }

  /** `remote` is as in `authenticate`. */
  async #verifyEnrolledProof(
    challenge: RunnerChallenge,
    proof: RunnerUpdateProof,
    remote: boolean,
  ) {
    this.#checkProofFormat(challenge, proof);
    if (proof.challengeId !== challenge.challengeId) throw authenticationFailed();
    const identity = z.object({ runnerId: RunnerIdSchema }).parse(proof.descriptor);
    const runner = await this.#store.runnerForAuthentication(identity.runnerId);
    // First, so that nobody elsewhere hears whether this key was ever ended.
    if (runner && remote && lendsOnlyItsBrowser(runner.allowedModules))
      throw authenticationFailed();
    if (runner?.revokedAt) throw runnerIdentityRevoked();
    if (!runner) throw authenticationFailed();
    const publicKey = normalizeRunnerEd25519PublicKey(runner.publicKeyPem);
    if (runnerPublicKeyFingerprint(publicKey) !== runner.publicKeyFingerprint) {
      throw new OpensteerError({
        code: "internal",
        message: "Enrolled Runner key is inconsistent",
      });
    }
    if (
      !verifyRunnerAuthenticationSignature(
        publicKey,
        {
          challenge,
          descriptor: proof.descriptor,
          signature: proof.signature,
        },
        this.#now(),
      )
    ) {
      throw authenticationFailed();
    }
    const claim = z
      .object({ runnerKind: z.enum(["main", "local", "managed"]) })
      .parse(proof.descriptor);
    if (runner.runnerKind !== claim.runnerKind) {
      if (runner.deviceProfile === "iphone") {
        const refusal = runnerDescriptorProfileRefusal(
          runner.deviceProfile,
          RunnerDescriptorSchema.parse(proof.descriptor),
        );
        if (refusal) throw new OpensteerError({ code: "forbidden", ...refusal });
      }
      throw authenticationFailed();
    }
    return runner;
  }
}

/**
 * A configured enrollment's replay identity. The token is part of it because a
 * platform that reissues a different token for the same slot is standing up a
 * different computer, not repeating itself.
 */
function configuredEnrollmentFingerprint(input: {
  readonly idempotencyKey: string;
  readonly token: string;
}): string {
  return `sha256:${createHash("sha256")
    .update(
      JSON.stringify([
        "opensteer-runner-configured-enrollment-v1",
        input.idempotencyKey,
        hashRunnerEnrollmentToken(input.token),
      ]),
    )
    .digest("base64url")}`;
}

function authenticationFailed(): OpensteerError {
  return new OpensteerError({ code: "unauthorized", message: "Runner authentication failed" });
}

function runnerIdentityRevoked(): OpensteerError {
  return new OpensteerError({
    code: "unauthorized",
    message: runnerIdentityRevokedMessage,
    reason: runnerIdentityRevokedReason,
  });
}
