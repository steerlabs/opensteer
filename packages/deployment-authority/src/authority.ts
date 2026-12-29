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

/** The inclusive API window an app or Home understands. */
export interface ServedApiVersions {
  readonly minimum: number;
  readonly current: number;
}

/** Whether this tree can speak to the Host that served a descriptor. */
export type HostApiCompatibility = "client-too-old" | "compatible" | "host-too-old";

export function windowCompatibility(
  home: ServedApiVersions,
  app: ServedApiVersions,
): HostApiCompatibility {
  if (home.current < app.minimum) return "host-too-old";
  if (home.minimum > app.current) return "client-too-old";
  return "compatible";
}

/**
 * The newest personal Host API this tree speaks. Apps and Homes advertise the same
 * kind of window. If they overlap, both speak the lower of their current versions.
 * Keep both numbers unchanged for routine releases. Announce new features
 * with Host capabilities. Use a feature beyond the negotiated version only
 * when the Home advertises it.
 */
export const hostApiVersion = 81;
/**
 * The oldest Home this tree opens as an app: an older one is asked to update. Additive changes
 * never move this floor. See docs/releases.md before retiring a protocol.
 */
export const minimumHostApiVersion = 81;
/**
 * The oldest app a Home still answers. An update reaches a Home and its apps at different times,
 * so this stays behind `minimumHostApiVersion` until the published apps have moved on. A call
 * retired since answers `unsupportedHostFeature`, which those apps read as one missing feature.
 * A custom interface isn't one of them: the desktop app states its own version for it, so the Home
 * can't tell how old it is.
 */
export const minimumServedApiVersion = 80;
/**
 * The interface epoch: each interface build records the one of the source it was made from, and
 * is served only while it is the Home's and its `hostApiVersion` meets `minimumHostApiVersion`. A
 * release adds one for a big redesign or a security fix in the interface, which starts the update
 * of every custom interface; an ordinary release leaves it, whatever its wire changes. The build
 * reads it and `hostApiVersion` from this file (`scripts/interface-stamp.mjs`): keep each a
 * literal.
 */
export const interfaceEpoch = 1;
/** Raise when apps/web starts requiring a new desktop bridge feature. */
export const desktopBridgeVersion = 1;
export const hostApiVersions: ServedApiVersions = {
  minimum: minimumHostApiVersion,
  current: hostApiVersion,
};
/** What a Home answers, which its descriptor states. */
export const servedApiVersions: ServedApiVersions = {
  minimum: minimumServedApiVersion,
  current: hostApiVersion,
};

export const hostApiVersionHeader = "x-opensteer-api-version";
export const hostApiCurrentHeader = "x-opensteer-api-current";

/** State the app's window by default. A number pins one exact version. */
export function apiVersionHeaders(
  versions: ServedApiVersions | number = hostApiVersions,
): Readonly<Record<string, string>> {
  const { minimum, current } =
    typeof versions === "number" ? { minimum: versions, current: versions } : versions;
  return {
    [hostApiVersionHeader]: String(minimum),
    [hostApiCurrentHeader]: String(current),
  };
}

/** Single-version transports (including client.attach) follow the verified Home descriptor. */
export function apiVersionForHost(currentApiVersion?: number): number {
  return Math.min(hostApiVersion, currentApiVersion ?? hostApiVersion);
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

/** Speak the highest common version, or refuse when the windows do not overlap. */
export function negotiatedHostApiVersion(
  headers: Headers,
  serves: ServedApiVersions = servedApiVersions,
): number | null {
  const minimum = statedVersion(headers[hostApiVersionHeader]);
  if (minimum === null) return null;
  const current =
    headers[hostApiCurrentHeader] === undefined
      ? minimum
      : statedVersion(headers[hostApiCurrentHeader]);
  if (current === null || current < minimum) return null;
  if (windowCompatibility(serves, { minimum, current }) !== "compatible") return null;
  return Math.min(current, serves.current);
}

/**
 * The Host's admission test and its callers' tests share this, so a caller
 * that forgets the version fails its own test instead of a person's Host.
 */
export function statesApiVersion(headers: Headers): boolean {
  return negotiatedHostApiVersion(headers) !== null;
}

const inEveryHome = [
  "automatic-models-v1",
  "model-access-v1",
  "tab-reopen-v1",
  /** The person can pin tabs: `tab.organize` takes `pinned`, and the layout marks them. */
  "tab-pins-v1",
  "tab-close-generation-v1",
  /** A message can include a page by its tab alone (`noBrowserSessionId`). */
  "page-by-tab-v1",
  "ownerViewWindows",
  /** Browser viewers can observe a target without requesting pictures. */
  "browser-target-control-v1",
  "browser-backend-v1",
  "browser-control-retarget-v1",
  "browser-search-suggestions-v1",
  /**
   * Account-brokered consent started from an app may finish in that app: it
   * returns the browser's one-use proof through `plugin.authorization.return`
   * instead of the browser signing into the Opensteer Account.
   */
  "integration-app-finish-v1",
  /**
   * `integration.*.authorization.begin` accepts `appReturnPort`, so a desktop
   * app's listener can receive that proof without a click.
   */
  "integration-app-return-port-v1",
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
  /**
   * The Host accepts `acceptDeferredWork` on detail subscriptions/snapshots/pages, `throughItemId`
   * for backward targeted paging, and `view: "work"` + `workAnchorId` for on-demand hydration of
   * folded tool/reasoning stretches.
   */
  "transcript-deferred-work-v1",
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
  /**
   * `harness.automaticUpdates.set` changes a computer's one automatic-updates
   * preference, where its environment offers `can.automaticEngineUpdates`.
   */
  "automatic-engine-updates-v1",
  /** A person can rename and delete their browser profiles. */
  "browser-profile-manage-v1",
  /** Clients can hold a voice call with its own agent through `voice.*`. */
  "voice-run-v1",
  /**
   * A person arranges their own task list: each open task carries `pinned` and `orderKey`, the
   * Home pages the list in that order, and `thread.place` moves or pins a task.
   */
  "task-arrangement-v1",
  /**
   * A person sorts their open tasks into named groups: the `settings` resource lists them in
   * order, each task carries `groupId`, `task.group.*` and `thread.group.set` change them,
   * and `thread.place` and `thread.start` take `groupId`.
   */
  "task-groups-v1",
  /**
   * A group stands in its person's list among their tasks: it carries `orderKey`, `task.group.move`
   * and `thread.place` go directly below a task or a group, and `task.group.create` makes one in
   * place of the task it takes. A Home with only `task-groups-v1` keeps its groups last.
   */
  "task-group-order-v1",
  /**
   * A person pins a group as they pin a task: it carries `pinned`, `task.group.move` takes
   * `pinned`, and `thread.place` goes directly below a group in Pinned too.
   */
  "task-group-pins-v1",
  /**
   * Tasks stopped on a usage limit carry `usageLimitResetAt` and `limitRecovery`, and
   * `thread.limitRecovery.set` / `settings.usageLimitRecovery.set` control automatic resume.
   */
  "usage-limit-recovery-v1",
  "ai-setup-v1",
  "restore-resume-v1",
  /**
   * One message starts a task (`thread.start`) or goes on in one, with the AI picked for it
   * (`execution`) and `delivery: "auto"`. With it come `thread.fork`, `thread.rewind`,
   * `thread.reminder`, `thread.markUnread`, `thread.backgroundWork.*`, `tasks.search`,
   * `file.search`, `harness.extraModels.set`, `defaultModel` in the execution preferences and
   * `runId` on `thread.inputQueue.resume`.
   */
  "message-execution-v1",
  /**
   * Tasks and automations follow the main computer when it changes: `mainComputer.change.preview`
   * says how many, and `thread.continueOnMainComputer` takes one along that stayed.
   */
  "work-follows-main-computer-v1",
] as const;

/**
 * Optional features a Host may or may not serve. A capability is never a
 * substitute for the epoch: it says a feature exists, not that the shared
 * semantics still hold. Unknown names are ignored, so a newer Host may
 * advertise capabilities an older client has never heard of.
 */
export const HostCapabilitySchema = z.enum([
  ...inEveryHome,
  "notification-preview-v1",
  "browser-passkeys-v1",
  "browser-sign-in-copy-status-v1",
  "browser-sign-in-copy-v1",
  "hosted-browser-v1",
  "task-preview-v1",
  "hosted-browser-exit-v1",
  /** This Host runs its own OAuth authorization server for native clients. */
  "native-oauth",
  /** This Host accepts a Personal remote session delivered in a request header. */
  "personal-session-header",
  /** A subscription may omit snapshot message history and its windows. */
  "snapshot-messages-omit-v1",
  /** `thread.events.list` takes `turns`: a page of whole turns rather than a count of events. */
  "history-turns-v1",
  "node-detail-v1",
  /** No longer advertised: no app a Home still serves reads it. Older Homes and saved lists carry it. */
  "tool-output-detail-v1",
  "place-events-v1",
  /** No longer advertised: agents show things through `screens-v1`. Saved lists carry it. */
  "person-show-v1",
  /** Every open app window answers agents (`client.workspace` takes `screen`), in a call or not. */
  "screens-v1",
  /** `asset.urls` and `/media` serve image files on the hosting computer. */
  "agent-images-v1",
  /** Run-scoped file references, media ranges and sandboxed visual attachments. */
  "transcript-media-v1",
  /** `harness.mcpServers.list`, `harness.mcpServer.signIn` and `harness.mcpServer.set`. */
  "mcp-servers-v1",
  /** `thread.start` takes the new task's `threadId`, so the app that starts it can open it at once. */
  "task-id-v1",
  "automation-reschedule-v1",
  "file-pieces-v1",
  "reply-folders-v1",
  /** `machines.workspaceRunning`. */
  "workspace-running-v1",
  /** `machines.services.list` and `machine.service.stop`. */
  "kept-services-v1",
  /**
   * A task can be a chat (`Thread.chat`): a Run in it that nobody wrote to finishes quietly.
   * `thread.start` takes `chat`, `thread.chat.set` changes it and `thread.items.page` takes
   * `view: "chat"`.
   */
  "chat-tasks-v1",
  /** The person can dismiss an agent access notice. */
  "agent-access-v1",
  /** `connection.authorize`, `.token.create` and `.update` take `sawSignInWarning`. */
  "sign-in-consent-v1",
  /**
   * The Home can belong to a company: `company.get`, `company.join`, `company.cancel`,
   * `company.leave`, `company.check`, and `company` in the `settings` resource of one that does.
   */
  "company-v1",
]);
export type HostCapability = z.infer<typeof HostCapabilitySchema>;

/**
 * What every Home this tree opens has: advertised without a condition since the first Home at
 * `minimumHostApiVersion`. Apps don't ask for it, because the answer can come after the question
 * matters. A Home goes on advertising it for released apps, which do. Raising the floor adds to it.
 */
export const everyHomeHas: ReadonlySet<HostCapability> = new Set(inEveryHome);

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
  own: ServedApiVersions = hostApiVersions,
): HostApiCompatibility {
  const parsed = NegotiatedDescriptorSchema.safeParse(descriptor);
  // A Host from before the window advertises one exact version.
  const minimum = parsed.success ? parsed.data.apiVersion : undefined;
  const current = parsed.success ? (parsed.data.currentApiVersion ?? minimum) : undefined;
  if (current === undefined || minimum === undefined) return "host-too-old";
  return windowCompatibility({ minimum, current }, own);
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
  url.searchParams.set(apiVersionQueryParameter, String(minimumHostApiVersion));
  url.searchParams.set(apiCurrentQueryParameter, String(hostApiVersion));
  return url;
}
