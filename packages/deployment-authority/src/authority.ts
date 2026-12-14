import {
  CanonicalOriginSchema,
  DeploymentIdSchema,
  DeploymentKindSchema,
  DeploymentShapeSchema,
  HostInstanceIdSchema,
} from "@opensteer/core";
import { z } from "zod";
import { isAppHostSuffix } from "@opensteer/shared/appFrame";

export const HostDiscoveryDeploymentSchema = DeploymentShapeSchema;
export type HostDiscoveryDeployment = z.infer<typeof HostDiscoveryDeploymentSchema>;

export const HostDiscoveryDocumentSchema = z.strictObject({
  canonicalOrigin: CanonicalOriginSchema,
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  hostKey: z.strictObject({
    algorithm: z.literal("Ed25519"),
  }),
  deploymentShape: HostDiscoveryDeploymentSchema,
});
export type HostDiscoveryDocument = z.infer<typeof HostDiscoveryDocumentSchema>;

export const HostDiscoveryEnvelopeSchema = z.strictObject({
  document: HostDiscoveryDocumentSchema,
  publicKey: z.strictObject({
    algorithm: z.literal("Ed25519"),
    spki: z.string().regex(/^[A-Za-z0-9_-]{40,200}$/u),
  }),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
});
export type HostDiscoveryEnvelope = z.infer<typeof HostDiscoveryEnvelopeSchema>;

export const HostBootstrapMethodSchema = z.enum([
  "pairing-code",
  "connect-grant",
  "password",
  "oidc",
]);
export type HostBootstrapMethod = z.infer<typeof HostBootstrapMethodSchema>;

/**
 * The personal Host API this tree speaks, and the oldest it still serves. Peers
 * speak the lower of their two current versions.
 *
 * 66 removed every team declaration from the personal wire at once, so both
 * numbers moved together: a released app speaking 65 reads a Home of this tree
 * as too new and asks to be updated. This is the one place where AGENTS.md rule
 * 6 ("wire changes that released apps read are additive and optional") does not
 * apply; removing the team server was the owner's decision.
 *
 * The same cutover removed `providerStateModes` from each environment: every
 * Runner now runs its engines as its own user, so the field said only whether
 * it ran engines, which its drivers already say. No app speaking 66 was
 * released before that, so it is one number, not two: CI admits exactly this
 * cutover (`.github/scripts/ci-stable-api.mjs`).
 *
 * 67 runs tasks on every computer: a Run's start is no longer held waiting for
 * another Run, a device says whether it is temporary and its live facts, a
 * device's capabilities and access policy carry its Run tasks switch, and a
 * Runner can be enrolled as temporary. No app speaking 66 was released, so this
 * too is one number, and CI admits it as its own cutover.
 *
 * 68 replaces configurable themes with published interface builds (thin) and removes the Chrome tab
 *    sharing grant and its associated wire fields (main).
 * 69 projects server tool receipts by canonical plugin ID with their server selector (thin),
 *    removes one-time pairing codes (`personal.remoteAccess.pairing.create`), gives every device
 *    one "Let agents use" switch, and lists device capabilities in order (main).
 * 73 binds plugin pages to their own connections and adds owner calls.
 * 74 moves cloud publishing onto plugin commands with exact operation IDs and pinned versions.
 * 75 lists every plugin in one catalogue (pages, servers, shares, numbered versions) under one
 *    set of grants, adds plugin tabs and transcript cards, and drops the folder form of
 *    plugins.install.
 * 76 makes a plugin one set of parts (sandbox, pages, a start, launch or attach server) published
 *    as one version, sets plugin access to Off or All, answers a schedule's ask as a Request
 *    (plugins.schedule.answer is gone), gives plugin code Home calls as its own connection and a
 *    data change notice, and records who started each workflow run.
 * 78 makes a phone interface a layout and its own screens: ui.publish { platform: "mobile" }
 *    takes a folder with layout.json, ui.get answers the layout, runtimeVersions and the mobile
 *    ui.update are gone, plugins.call takes readOnly and plugins.page.view a path.
 * 79 combines one Opensteer per account on one main computer with Devices and unified plugins +
 *    custom interfaces.
 * 80 makes a connected agent its own entity: its direct work makes no task and no session, its
 *    asks originate from its connection (`originatingConnectionId`) with no task, its live state
 *    is `host.agent-live` by connection, and the person stops and resumes it (`agent.stop`,
 *    `agent.resume`, `stoppedAt`). Both numbers move: the next Stable ships its phone app with it.
 */
export const hostApiVersion = 80;
/**
 * The oldest app this Home still serves. An app states its own `hostApiVersion`, and a Home serves
 * it from this number to its own: an app a release behind its Home keeps working, and an app
 * ahead of its Home asks for the Home to be updated. So this stays put when the wire only gains
 * something, and moves when a served app could no longer read or be read
 * (`personal-wire.test.ts` says which).
 */
export const minimumHostApiVersion = 80;
/**
 * The interface epoch: each interface build records the one of the source it was made from, and
 * is served only while it is the Home's and its `hostApiVersion` meets `minimumHostApiVersion`. A
 * release adds one for a big redesign or a security fix in the interface, which starts the update
 * of every custom interface; an ordinary release leaves it, whatever its wire changes. The build
 * reads it and `hostApiVersion` from this file (`scripts/interface-stamp.mjs`): keep each a
 * literal.
 */
export const interfaceEpoch = 1;
/**
 * A personal caller states its own version in both: it is served by a Host at or past it whose
 * minimum it meets. The pair remains because a Host reads a window.
 */
export const hostApiVersionHeader = "x-opensteer-api-version";
export const hostApiCurrentHeader = "x-opensteer-api-current";
/** What every caller that can set headers sends to a Host. */
export function apiVersionHeaders(personalVersion?: number): Readonly<Record<string, string>> {
  return {
    [hostApiVersionHeader]: String(personalVersion ?? hostApiVersion),
    [hostApiCurrentHeader]: String(personalVersion ?? hostApiVersion),
  };
}

type Headers = Readonly<Record<string, string | readonly string[] | undefined>>;

function statedVersion(stated: unknown): number | null {
  const version =
    typeof stated === "number"
      ? stated
      : typeof stated === "string" && /^[1-9][0-9]{0,8}$/u.test(stated)
        ? Number(stated)
        : Number.NaN;
  return Number.isSafeInteger(version) ? version : null;
}

/** The app versions a Host serves: from the oldest it still reads, to its own. */
export interface ServedApiVersions {
  readonly minimum: number;
  readonly current: number;
}
const served: ServedApiVersions = { minimum: minimumHostApiVersion, current: hostApiVersion };

/**
 * The personal API version a caller is served, or null when the Host does not serve it: the
 * caller is older than the Host's minimum, or newer than the Host itself.
 */
export function negotiatedHostApiVersion(
  headers: Headers,
  serves: ServedApiVersions = served,
): number | null {
  const minimum = statedVersion(headers[hostApiVersionHeader]);
  if (minimum === null) return null;
  const current =
    headers[hostApiCurrentHeader] === undefined
      ? minimum
      : statedVersion(headers[hostApiCurrentHeader]);
  if (current === null || current < minimum) return null;
  if (minimum > serves.current || current < serves.minimum) return null;
  return Math.min(current, serves.current);
}

/**
 * The Host's admission test and its callers' tests share this, so a caller
 * that forgets the version fails its own test instead of a person's Host.
 */
export function statesApiVersion(headers: Headers): boolean {
  return negotiatedHostApiVersion(headers) !== null;
}

/**
 * Optional features a Host may or may not serve. A capability is never a
 * substitute for the epoch: it says a feature exists, not that the shared
 * semantics still hold. Unknown names are ignored, so a newer Host may
 * advertise capabilities an older client has never heard of.
 */
export const HostCapabilitySchema = z.enum([
  /** Device setup and switches, plus explicit opt-in to device-access Request reads. */
  "devices-v1",
  /** No longer advertised: no app a Home still serves reads it. Older Homes and saved lists carry it. */
  "device-drivers-v1",
  /**
   * One iPhone Device can be paired with multiple Mac screen drivers:
   * `iphone.screen.attach` accepts `identityHash`, `iphone.screen.detach`
   * accepts `driverRunnerId` and reports `remainingDrivers`.
   */
  "multi-mac-screen-drivers-v1",
  "automatic-models-v1",
  "plugin-account-access-v1",
  "model-access-v1",
  "notification-preview-v1",
  "tab-reopen-v1",
  "iphone-apps-v1",
  "ownerViewWindows",
  /** Browser viewers can observe a target without requesting pictures. */
  "browser-target-control-v1",
  "browser-backend-v1",
  "browser-passkeys-v1",
  "browser-control-retarget-v1",
  "browser-search-suggestions-v1",
  /** This Host runs its own OAuth authorization server for native clients. */
  "native-oauth",
  /**
   * Account-brokered consent started from an app may finish in that app: it
   * returns the browser's one-use proof through `plugin.authorization.return`
   * instead of the browser signing into the Opensteer Account.
   */
  "integration-app-finish-v1",
  /**
   * Static multi-file app bundles, version history & rollback, same-origin
   * App Bridge SDK (`/__opensteer/*`), per-app KV, and swappable UI surfaces.
   */
  "programmable-apps-v1",
  /**
   * `integration.*.authorization.begin` accepts `appReturnPort`, so a desktop
   * app's listener can receive that proof without a click.
   */
  "integration-app-return-port-v1",
  /** This Host accepts a Personal remote session delivered in a request header. */
  "personal-session-header",
  /** Threads can be renamed, and a new one can ask to be named from its first message. */
  "thread-titles-v1",
  /** `thread.sendMessage` and `voice.start` accept the sender's `origin`. */
  "message-origin-v1",

  "task-marks-v1",
  /**
   * A conversation's family can be read without its history: `triggers.list`
   * filters by `anchorThreadId`, and `thread.assignments.list` by `open`.
   */
  "task-family-v1",
  /** A subscription may omit snapshot message history and its windows. */
  "snapshot-messages-omit-v1",
  /** `thread.events.list` takes `turns`: a page of whole turns rather than a count of events. */
  "history-turns-v1",
  /**
   * The Host accepts `acceptDeferredWork` on detail subscriptions/snapshots/pages, `throughItemId`
   * for backward targeted paging, and `view: "work"` + `workAnchorId` for on-demand hydration of
   * folded tool/reasoning stretches.
   */
  "transcript-deferred-work-v1",
  "node-detail-v1",
  /** No longer advertised: no app a Home still serves reads it. Older Homes and saved lists carry it. */
  "tool-output-detail-v1",
  "place-events-v1",
  "person-show-v1",
  /** The foreground client can lend an agent its workspace over its attached socket. */
  "workspace-v1",
  /**
   * The Host moves quiet tasks to Done (`Thread.doneReason`), lists Done
   * tasks newest Done first (`tasks.list` `done`), keeps each person's
   * `viewer.quietTasks.update` choice, and reopens a Done task its writer may
   * reopen rather than refusing their message.
   */
  "quiet-tasks-v1",
  /** A Runner can inspect and update a person's installed engine CLI. */
  "harness-update-v1",
  /** `asset.urls` and `/media` serve image files on the hosting computer. */
  "agent-images-v1",
  /** A person can rename and delete their browser profiles. */
  "browser-profile-manage-v1",
  /** Clients can hold a voice call with its own agent through `voice.*`. */
  "voice-run-v1",
  /**
   * A person arranges their own task list: each open task carries `pinned` and `orderKey`, the
   * Home pages the list in that order, and `thread.place` moves or pins a task.
   */
  "task-arrangement-v1",
]);
export type HostCapability = z.infer<typeof HostCapabilitySchema>;

/**
 * `apiVersion` and `capabilities` sit outside the signed `authority` envelope
 * deliberately: they are not identity, they change on every Host upgrade, and
 * signing them would make a protocol bump rewrite the bytes every Account
 * directory has pinned. They carry no authority of their own — the verified
 * endpoint's transport is what makes them worth reading — and the epoch is
 * checked only to decide whether to keep talking, never to grant anything.
 *
 * The outer object is tolerant because it is a response: a Host one epoch ahead
 * may add a field, and an older client must still read the epoch that tells it
 * so rather than fail the parse.
 */
/**
 * A Home's answer to a client's fresh nonce, signed with its Host key: what
 * lets a client that saved a Home's key know the address still answers as
 * that Home before it sends it any credential.
 */
export const HostIdentityProofSchema = z.strictObject({
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  signature: z.string().min(1).max(128),
});
export type HostIdentityProof = z.infer<typeof HostIdentityProofSchema>;

/** What every Host serves at `/.well-known/opensteer`, before a Home answers a proof nonce. */
export const HostDescriptorBaseSchema = z.object({
  kind: DeploymentKindSchema,
  /**
   * The Host's minimum: a client from before the window compares it for
   * equality, so it attaches while the Host still serves it.
   */
  apiVersion: z.number().int().positive(),
  /** The version the Host speaks to a caller as new as it. */
  currentApiVersion: z.number().int().positive().optional(),
  authority: HostDiscoveryEnvelopeSchema,
  bootstrapMethods: z.array(HostBootstrapMethodSchema).max(4),
  capabilities: z.array(z.string().min(1).max(64)).max(64),
  /**
   * A networked Home's app host suffix: its apps open at `https://<appkey>.<suffix>`, served by
   * the Home. A client that frames an app only at an address it knows to be the Home's own (the
   * desktop app) learns that address here, at the Home's verified canonical origin.
   */
  appHostSuffix: z.string().refine(isAppHostSuffix).optional(),
});

export const HostDescriptorSchema = HostDescriptorBaseSchema.extend({
  /** Present when a Personal request carried `?proof=<nonce>`. */
  identityProof: HostIdentityProofSchema.optional(),
});
export type HostDescriptor = z.infer<typeof HostDescriptorSchema>;

/** The bytes a Home signs to answer a nonce, naming the identity it answers as. */
export function hostIdentityProofBytes(input: {
  readonly nonce: string;
  readonly document: Pick<
    HostDiscoveryDocument,
    "canonicalOrigin" | "deploymentId" | "hostInstanceId"
  >;
}): Uint8Array {
  return new TextEncoder().encode(
    `opensteer-host-identity-proof-v1\0${JSON.stringify({
      nonce: input.nonce,
      canonicalOrigin: input.document.canonicalOrigin,
      deploymentId: input.document.deploymentId,
      hostInstanceId: input.document.hostInstanceId,
    })}`,
  );
}

/** Whether this tree can speak to the Host that served a descriptor. */
export type HostApiCompatibility = "client-too-old" | "compatible" | "host-too-old";

/**
 * Read a Host's epoch out of an unparsed descriptor.
 *
 * Deliberately tolerant of the whole document: a Host old enough to predate
 * the epoch serves a descriptor without one, and answering "that Host is too
 * old" is more use to a person than failing the descriptor parse.
 */
const NegotiatedDescriptorSchema = z.object({
  kind: DeploymentKindSchema,
  apiVersion: z.number().int().positive().optional(),
  currentApiVersion: z.number().int().positive().optional(),
});

export function hostApiCompatibility(
  descriptor: unknown,
  own: number = hostApiVersion,
): HostApiCompatibility {
  const parsed = NegotiatedDescriptorSchema.safeParse(descriptor);
  // A Host from before the window advertises one exact version.
  const minimum = parsed.success ? parsed.data.apiVersion : undefined;
  const current = parsed.success ? (parsed.data.currentApiVersion ?? minimum) : undefined;
  // A Host behind this app would be asked for things it does not have.
  if (current === undefined || current < own) return "host-too-old";
  if (minimum === undefined || minimum > own) return "client-too-old";
  return "compatible";
}

/** The advertised capabilities this tree knows the names of; the rest are noise. */
export function knownHostCapabilities(advertised: readonly string[]): readonly HostCapability[] {
  const known = new Set<HostCapability>();
  for (const name of advertised) {
    const parsed = HostCapabilitySchema.safeParse(name);
    if (parsed.success) known.add(parsed.data);
  }
  return [...known];
}

/** Exact bytes signed by a Host for public route discovery. */
export function hostDiscoverySigningBytes(document: HostDiscoveryDocument): Uint8Array {
  const value = HostDiscoveryDocumentSchema.parse(document);
  return new TextEncoder().encode(
    `opensteer-host-discovery-v4\0${JSON.stringify({
      canonicalOrigin: value.canonicalOrigin,
      deploymentId: value.deploymentId,
      hostInstanceId: value.hostInstanceId,
      hostKey: {
        algorithm: value.hostKey.algorithm,
      },
      deploymentShape: value.deploymentShape,
    })}`,
  );
}

function sameDiscoveryDeployment(
  left: HostDiscoveryDeployment,
  right: HostDiscoveryDeployment,
): boolean {
  return left.kind === right.kind;
}

export function sameDiscoveryDocument(
  left: HostDiscoveryDocument,
  right: HostDiscoveryDocument,
): boolean {
  return (
    left.canonicalOrigin === right.canonicalOrigin &&
    left.deploymentId === right.deploymentId &&
    left.hostInstanceId === right.hostInstanceId &&
    left.hostKey.algorithm === right.hostKey.algorithm &&
    sameDiscoveryDeployment(left.deploymentShape, right.deploymentShape)
  );
}

interface HostAuthorityIdentity {
  readonly canonicalOrigin: string;
  readonly deploymentId: string;
  readonly hostInstanceId: string;
  readonly hostKeyFingerprint: string;
}

export function hostAuthorityIdentityMatches(
  discovery: HostDiscoveryDocument,
  hostKeyFingerprint: string,
  identity: HostAuthorityIdentity,
): boolean {
  return (
    discovery.deploymentId === identity.deploymentId &&
    discovery.hostInstanceId === identity.hostInstanceId &&
    discovery.canonicalOrigin === identity.canonicalOrigin &&
    hostKeyFingerprint === identity.hostKeyFingerprint
  );
}

export const apiVersionQueryParameter = "opensteer_api_version";
export const apiCurrentQueryParameter = "opensteer_api_current";

/** A browser cannot set WebSocket headers, so a socket states its versions in its URL. */
export function setApiVersionQuery(url: URL): URL {
  url.searchParams.set(apiVersionQueryParameter, String(hostApiVersion));
  url.searchParams.set(apiCurrentQueryParameter, String(hostApiVersion));
  return url;
}
