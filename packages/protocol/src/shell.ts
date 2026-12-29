import { DeviceRefusalContextSchema } from "./devices.js";
import {
  ComputerFolderSchema,
  IsoDateTimeSchema,
  RunIdSchema,
  RunnerIdSchema,
  ThreadIdSchema,
  UserIdSchema,
  type RunnerId,
} from "@opensteer/core";
import { z } from "zod";
import type { LiveMachineFacts } from "./runner.js";
import {
  RunnerAuxiliaryChallengeSchema,
  RunnerAuxiliaryFrameFenceSchema,
  RunnerAuxiliaryHeartbeatSchema,
  RunnerAuxiliaryLeaseRenewedSchema,
  RunnerAuxiliaryRejectedSchema,
  RunnerAuxiliaryTicketSchema,
  RunnerAuxiliaryWelcomeSchema,
} from "./runner-auxiliary.js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

export const ShellSessionIdSchema = z
  .string()
  .regex(new RegExp(`^shs_${uuid}$`, "i"))
  .brand<"ShellSessionId">();
export type ShellSessionId = z.infer<typeof ShellSessionIdSchema>;

/**
 * The exact byte layout of an `ssh-ed25519` public key blob: the algorithm
 * name string, then the 32-byte public key, each length-prefixed. A caller
 * pins this into `known_hosts`, so anything that is not this precise structure
 * is refused rather than trusted as a host key.
 */
const sshEd25519KeyBlobLength = 51;
const sshEd25519KeyPrefix = Object.freeze([
  0, 0, 0, 11, 115, 115, 104, 45, 101, 100, 50, 53, 53, 49, 57, 0, 0, 0, 32,
]);

function decodeBase64ToBytes(value: string): Uint8Array | null {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Whether a string is a single canonical `ssh-ed25519` public key.
 *
 * A base64 regex is not enough: a host key is pinned and then trusted, so it
 * must decode to exactly the 51-byte ed25519 blob — the algorithm name, the
 * 32-byte key, nothing before or after — and the base64 must be its canonical
 * encoding, so two spellings can never name the same machine.
 */
export function isCanonicalEd25519SshPublicKey(value: string): boolean {
  const space = value.indexOf(" ");
  if (space === -1 || value.indexOf(" ", space + 1) !== -1) return false;
  if (value.slice(0, space) !== "ssh-ed25519") return false;
  const encoded = value.slice(space + 1);
  const bytes = decodeBase64ToBytes(encoded);
  if (!bytes || bytes.length !== sshEd25519KeyBlobLength) return false;
  for (let index = 0; index < sshEd25519KeyPrefix.length; index += 1) {
    if (bytes[index] !== sshEd25519KeyPrefix[index]) return false;
  }
  // Reject a non-canonical encoding (padding, whitespace, alphabet) by
  // requiring the bytes to round-trip to the exact string presented.
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary) === encoded;
}

const ShellHostPublicKeySchema = z
  .string()
  .max(128)
  .refine(isCanonicalEd25519SshPublicKey, "Machine host key must be a canonical ssh-ed25519 key");

/**
 * What a computer offers callers that reach it over SSH.
 *
 * The host key is the only thing a caller can pin, so it travels in the module
 * descriptor rather than a column of its own: it is a claim the machine makes
 * about itself, persisted with everything else the machine claims.
 */
export const RunnerShellModuleSchema = z.object({
  hostPublicKey: ShellHostPublicKeySchema,
  platform: z.enum(["darwin", "linux", "win32"]),
});
export type RunnerShellModule = z.infer<typeof RunnerShellModuleSchema>;

export const machineAccessMaxShares = 32;
/**
 * How long a share path may be, counted the way the machine that enforces it
 * counts: UTF-8 bytes.
 *
 * The helper on the far side measures bytes, so a path this side accepted as
 * 1,024 "characters" could be 3,000 bytes there — refused at init, taking
 * every session to that computer down with it. One unit, measured once.
 */
export const machineAccessSharePathMaxBytes = 1_024;

const sharePathEncoder = new TextEncoder();

/** A share path's length in the unit the helper enforces. */
export function machineAccessSharePathByteLength(path: string): number {
  return sharePathEncoder.encode(path).length;
}

export const MachineAccessShareSchema = z.strictObject({
  mode: z.enum(["read", "read-write"]),
  // A UTF-16 unit is never more than a UTF-8 byte, so this bound admits every
  // path the byte rule below accepts and nothing enormous; the exact rule
  // lives in `machineAccessShareComponents`, which every surface shares.
  path: z.string().min(1).max(machineAccessSharePathMaxBytes),
});
const MachineAccessShareViewSchema = z.object(MachineAccessShareSchema.shape);
export type MachineAccessShare = z.infer<typeof MachineAccessShareSchema>;

export const MachineAccessReachSchema = z.enum(["nobody", "owner", "deployment"]);
export type MachineAccessReach = z.infer<typeof MachineAccessReachSchema>;

/**
 * The components of a share path, or null when the path is not one this
 * Deployment will store.
 *
 * Shares are compared by component and never by string prefix, because
 * `/Users/person/Pictures2` is not inside `/Users/person/Pictures`. A path that is
 * not already in its component-normalized form is refused rather than
 * rewritten: the person typed a folder, and silently storing a different one
 * would make the Computers page disagree with what the machine enforces.
 *
 * A NUL is refused outright: it cannot survive the C string the helper opens
 * the folder with, so a path carrying one names a different folder there.
 */
export function machineAccessShareComponents(path: string): readonly string[] | null {
  if (path.includes("\0")) return null;
  if (machineAccessSharePathByteLength(path) > machineAccessSharePathMaxBytes) return null;
  if (/^[A-Za-z]:[\\/]/u.test(path)) {
    const components = path.slice(3).split(/[\\/]/u);
    for (const component of components) {
      if (
        !component ||
        component.length > 255 ||
        /[ .]$/u.test(component) ||
        /[<>:"|?*]/u.test(component) ||
        Array.from(component).some((c) => c.charCodeAt(0) < 32)
      )
        return null;
      const base = component.split(".", 1)[0]?.replace(/ +$/u, "");
      if (base && /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/iu.test(base))
        return null;
    }
    return [path.slice(0, 2), ...components];
  }
  if (!path.startsWith("/")) return null;
  const components = path.slice(1).split("/");
  if (components.length === 0) return null;
  for (const component of components) {
    if (component === "" || component === "." || component === "..") return null;
  }
  return components;
}

// Use a separate comparison key to preserve the path a person chose.
// A drive root cannot be a POSIX component because it includes a slash.
function shareComparisonComponents(path: string): readonly string[] | null {
  const parts = machineAccessShareComponents(path);
  if (!parts || path.startsWith("/")) return parts;
  return parts.map((part, index) => {
    if (index === 0) return `${part.toUpperCase()}/`;
    // Windows compares individual characters. Expanding ß into SS could
    // make a newly granted directory look like an existing permission.
    return Array.from(part, (character) => {
      const upper = character.toUpperCase();
      return upper.length === character.length ? upper : character;
    }).join("");
  });
}

function shareIsInside(inner: readonly string[], outer: readonly string[]): boolean {
  if (outer.length > inner.length) return false;
  return outer.every((component, index) => component === inner[index]);
}

// Desktop stores profiles under the app-data directory, either directly or
// in Electron's session tree (desktopDeploymentPaths).
const browserProfileRoots = [
  ["library", "application support"],
  [".config"],
  ["appdata", "roaming"],
].flatMap((base) => [
  [...base, "opensteer", "session", "browser-profiles"],
  [...base, "opensteer", "browser-profiles"],
]);

/**
 * A read-only share can expose profile data too. Compare whole components
 * in either direction. Unknown layouts and ambiguous paths count as possible
 * access. A path alone cannot reveal a link target on another computer.
 */
export function sharesMayReachBrowserProfiles(shares: readonly MachineAccessShare[]): boolean {
  return shares.some(({ path }) => {
    const expanded = path.startsWith("~\\")
      ? "C:\\Users\\_" + path.slice(1)
      : path.replace(/^~(?=\/|$)/u, "/home/_");
    const parts = machineAccessShareComponents(expanded)?.map((part) => part.toLowerCase());
    if (!parts || parts.some((part) => /[~\\]| -> |\.lnk$/u.test(part))) return true;
    if (/^[a-z]:$/u.test(parts[0]!)) parts.shift();
    const root = parts[0];
    if (root !== "users" && root !== "home" && root !== "root") return true;
    const relative = parts.slice(root === "root" ? 1 : 2);
    if (relative.includes("browser-profiles")) return true;
    const folder = relative.map((part) =>
      /^opensteer (beta|development|test|trial)$/u.test(part) ? "opensteer" : part,
    );
    return browserProfileRoots.some(
      (profile) => shareIsInside(profile, folder) || shareIsInside(folder, profile),
    );
  });
}

/**
 * Every reason a set of shares cannot be stored, each a complete sentence that
 * names the folders involved.
 */
export function machineAccessShareIssues(shares: readonly MachineAccessShare[]): readonly string[] {
  const issues: string[] = [];
  const accepted: { readonly components: readonly string[]; readonly path: string }[] = [];
  for (const share of shares) {
    if (share.path.includes("\0")) {
      issues.push("A shared folder path cannot contain a NUL character.");
      continue;
    }
    const bytes = machineAccessSharePathByteLength(share.path);
    if (bytes > machineAccessSharePathMaxBytes) {
      issues.push(
        `${share.path} is ${bytes.toLocaleString("en-US")} bytes long; a shared folder path must be at most ${machineAccessSharePathMaxBytes.toLocaleString("en-US")} bytes of UTF-8.`,
      );
      continue;
    }
    const components = shareComparisonComponents(share.path);
    if (!components) {
      issues.push(
        `${share.path} must be an absolute folder path with no "." or ".." component, no repeated slash, and no trailing slash.`,
      );
      continue;
    }
    const duplicate = accepted.find(
      (other) =>
        other.components.length === components.length &&
        shareIsInside(components, other.components),
    );
    if (duplicate) {
      issues.push(`${share.path} is shared twice.`);
      continue;
    }
    const outer = accepted.find((other) => shareIsInside(components, other.components));
    if (outer) {
      issues.push(`${share.path} is inside ${outer.path}, which is already shared.`);
      continue;
    }
    const inner = accepted.find((other) => shareIsInside(other.components, components));
    if (inner) {
      issues.push(`${share.path} contains ${inner.path}, which is already shared.`);
      continue;
    }
    accepted.push({ components, path: share.path });
  }
  return issues;
}

/**
 * What one computer permits callers from other computers.
 *
 * `commands` is deliberately not a list of allowed commands: they run as the
 * OS account that runs the Runner, so the switch is the whole truth about what
 * it grants. Only folder shares are enforced, because only they can be.
 */
export const MachineAccessPolicySchema = z
  .strictObject({
    /**
     * "Let agents use this device": when off, agents can use nothing on it and cannot ask, whatever
     * else is allowed. The main computer is always in use. Omitted reads as on; every row the Home
     * writes states it, and a new Mac or phone starts with it off.
     */
    use: z.boolean().optional(),
    browser: z.boolean().optional(),
    apps: z.boolean().optional(),
    /** Whether tasks run on this computer. Omitted reads as on. */
    agents: z.boolean().optional(),
    keepAwakeWhilePluggedIn: z.boolean().optional(),
    reach: MachineAccessReachSchema,
    commands: z.boolean(),
    forwarding: z.boolean(),

    shares: z.array(MachineAccessShareSchema).max(machineAccessMaxShares),
  })
  .superRefine((policy, context) => {
    for (const message of machineAccessShareIssues(policy.shares)) {
      context.addIssue({ code: "custom", message, path: ["shares"] });
    }
  });
export const MachineAccessPolicyViewSchema = z
  .object({
    ...MachineAccessPolicySchema.shape,
    shares: z.array(MachineAccessShareViewSchema).max(machineAccessMaxShares),
  })
  .superRefine((policy, context) => {
    for (const message of machineAccessShareIssues(policy.shares)) {
      context.addIssue({ code: "custom", message, path: ["shares"] });
    }
  });
export type MachineAccessPolicy = z.infer<typeof MachineAccessPolicySchema>;

/**
 * The capabilities a device's stored policy backs, by their open capability id: Browser, Screen &
 * apps, Files, Run commands, and running tasks there. Everything else a device reports (Calendar,
 * Photos, …) is allowed by its own approval, not by the policy.
 */
export const devicePolicyCapabilities = ["browser", "apps", "files", "commands", "agents"] as const;
export type DevicePolicyCapability = (typeof devicePolicyCapabilities)[number];
export function isDevicePolicyCapability(id: string): id is DevicePolicyCapability {
  return (devicePolicyCapabilities as readonly string[]).includes(id);
}

type DeviceAccessPolicyFields = Pick<
  MachineAccessPolicy,
  "use" | "browser" | "apps" | "agents" | "reach" | "commands"
>;

/** What the person allowed on a device, each as stored, whatever its master switch says. */
export function deviceAllowed(
  policy: Partial<DeviceAccessPolicyFields> & Pick<MachineAccessPolicy, "reach">,
): Record<DevicePolicyCapability, boolean> & { use: boolean } {
  return {
    use: policy.use ?? true,
    browser: policy.browser ?? true,
    apps: policy.apps ?? true,
    files: policy.reach !== "nobody",
    // Run commands reaches the computer as Files does, so it is allowed only with Files.
    commands: policy.reach !== "nobody" && (policy.commands ?? false),
    agents: policy.agents ?? true,
  };
}

/**
 * The policy with exactly one capability allowed or not. Run commands needs Files, so allowing it
 * allows Files too, and taking Files away takes Run commands with it; allowing Files alone leaves
 * Run commands off.
 */
export function withDeviceCapability<P extends MachineAccessPolicy>(
  policy: P,
  capability: DevicePolicyCapability | "use",
  on: boolean,
): P {
  const allowed = deviceAllowed(policy);
  switch (capability) {
    case "files":
      return on
        ? allowed.files
          ? policy
          : { ...policy, reach: "owner", commands: false }
        : { ...policy, reach: "nobody", commands: false };
    case "commands":
      return on
        ? { ...policy, reach: allowed.files ? policy.reach : "owner", commands: true }
        : { ...policy, commands: false };
    default:
      return { ...policy, [capability]: on };
  }
}

/**
 * What agents may use on a device now: each allowed capability, only while "Let agents use this
 * device" is on.
 */
export function deviceAccess(
  policy: Partial<DeviceAccessPolicyFields> & Pick<MachineAccessPolicy, "reach">,
): Record<DevicePolicyCapability, boolean> & { use: boolean } {
  const allowed = deviceAllowed(policy);
  return {
    use: allowed.use,
    browser: allowed.use && allowed.browser,
    apps: allowed.use && allowed.apps,
    files: allowed.use && allowed.files,
    commands: allowed.use && allowed.commands,
    agents: allowed.use && allowed.agents,
  };
}

/**
 * Whether `next` lets agents use anything on a device that `stored` does not: a switch turned on,
 * wider reach, forwarding, or a folder shared that no stored share covers as fully. A change that
 * only narrows or keeps what is allowed reads false.
 */
export function machineAccessWidens(
  stored: MachineAccessPolicy,
  next: MachineAccessPolicy,
): boolean {
  const before = deviceAllowed(stored);
  const after = deviceAllowed(next);
  if ((Object.keys(after) as (keyof typeof after)[]).some((key) => after[key] && !before[key]))
    return true;
  const reach = MachineAccessReachSchema.options;
  if (reach.indexOf(next.reach) > reach.indexOf(stored.reach)) return true;
  if (next.forwarding && !stored.forwarding) return true;
  return next.shares.some((share) => {
    const inner = shareComparisonComponents(share.path);
    return !stored.shares.some((held) => {
      const outer = shareComparisonComponents(held.path);
      return (
        inner !== null &&
        outer !== null &&
        shareIsInside(inner, outer) &&
        (held.mode === "read-write" || share.mode === "read")
      );
    });
  });
}

export const machineAccessPolicyDefault: MachineAccessPolicy = Object.freeze({
  reach: "nobody",
  commands: false,
  forwarding: false,

  shares: [],
});

/**
 * What a main computer's policy always holds: it has no "Let agents use" switch (agents always use
 * it), and its Browser and Run tasks are fixed on. Screen & apps, Files and the rest stay the
 * person's to set. Every place that makes a computer main (its first handshake, its promotion when
 * the main computer changes, each handshake after) writes these.
 */
export const mainComputerPolicyFixed = Object.freeze({
  use: true,
  browser: true,
  agents: true,
} as const);

/**
 * A device the Home has just met: agents may not use it until the person turns it on, and then
 * use nothing nobody allowed ("Not yet: agents ask first"). Every capability is written out, since
 * an omitted one reads as allowed.
 */
export const newDeviceAccessPolicy: MachineAccessPolicy = Object.freeze({
  ...machineAccessPolicyDefault,
  use: false,
  browser: false,
  apps: false,
  agents: false,
});

/** Who the target is serving, so its audit and its refusals can say so. */
export const ShellSessionAuthoritySchema = z.strictObject({
  callerMachineName: z.string().min(1).max(160),
  policyRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  requestedBy: UserIdSchema,
  runId: RunIdSchema,
  sessionId: ShellSessionIdSchema,
  /** The reservation time, the single instant every surface reports. */
  startedAt: IsoDateTimeSchema,
  threadId: ThreadIdSchema,
  threadTitle: z.string().max(240),
});
export type ShellSessionAuthority = z.infer<typeof ShellSessionAuthoritySchema>;

export const ShellCloseReasonSchema = z.enum([
  "client-closed",
  "target-closed",
  "run-ended",
  "stopped-by-owner",
  "policy-changed",
  "machine-revoked",
  "machine-disconnected",
  "host-shutdown",
  "protocol-error",
  "idle-timeout",
  "open-timeout",
  "open-failed",
]);
export type ShellCloseReason = z.infer<typeof ShellCloseReasonSchema>;

/** The SSH channel an audited request belongs to, as the wire numbers them. */
const ShellAuditChannelSchema = z.number().int().nonnegative().max(4_294_967_295);
const ShellAuditPathSchema = z.string().min(1).max(1_024);

/**
 * One audited SSH request, persisted exactly as the helper reported it.
 *
 * `truncated` is the only member the Host writes itself, once, when a session
 * produced more requests than a row may hold.
 */
export const ShellAuditEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    channel: ShellAuditChannelSchema,
    command: z.string().max(4_096),
    commandTruncated: z.literal(true).optional(),
    kind: z.literal("exec"),
  }),
  z.strictObject({
    channel: ShellAuditChannelSchema,
    kind: z.literal("sftp.open"),
    mode: z.enum(["read", "write"]),
    path: ShellAuditPathSchema,
  }),
  z.strictObject({
    channel: ShellAuditChannelSchema,
    kind: z.literal("sftp.mutate"),
    op: z.enum(["mkdir", "remove", "rename", "setstat"]),
    path: ShellAuditPathSchema,
    target: ShellAuditPathSchema.optional(),
  }),
  z.strictObject({
    channel: ShellAuditChannelSchema,
    host: z.string().min(1).max(255),
    kind: z.literal("forward"),
    port: z.number().int().min(1).max(65_535),
  }),
  z.strictObject({
    channel: ShellAuditChannelSchema.optional(),
    detail: z.string().max(512),
    kind: z.literal("denied"),
    what: z.enum(["exec", "shell", "pty", "env", "subsystem", "sftp", "forward", "global-request"]),
  }),
  z.strictObject({
    channel: ShellAuditChannelSchema,
    exitSignal: z.string().min(1).max(64).optional(),
    exitStatus: z.number().int().min(0).max(255).optional(),
    kind: z.literal("channel.closed"),
  }),
  z.strictObject({ kind: z.literal("truncated") }),
]);
const ShellAuditEventViewSchema = z.discriminatedUnion("kind", [
  z.object(ShellAuditEventSchema.options[0].shape),
  z.object(ShellAuditEventSchema.options[1].shape),
  z.object(ShellAuditEventSchema.options[2].shape),
  z.object(ShellAuditEventSchema.options[3].shape),
  z.object(ShellAuditEventSchema.options[4].shape),
  z.object(ShellAuditEventSchema.options[5].shape),
  z.object(ShellAuditEventSchema.options[6].shape),
]);
export type ShellAuditEvent = z.infer<typeof ShellAuditEventSchema>;

/** At most 1,000 reported requests plus the one marker that says so. */
export const shellAuditEventCap = 1_000;

const shellFrameBase = { ...RunnerAuxiliaryFrameFenceSchema.shape } as const;

export const HostToShellModuleMessageSchema = z.discriminatedUnion("type", [
  RunnerAuxiliaryChallengeSchema,
  RunnerAuxiliaryWelcomeSchema,
  RunnerAuxiliaryRejectedSchema,
  RunnerAuxiliaryLeaseRenewedSchema,
  z.strictObject({
    ...shellFrameBase,
    authority: ShellSessionAuthoritySchema,
    dataTicket: RunnerAuxiliaryTicketSchema,
    /**
     * This computer's display name, as the Deployment knows it. The helper puts
     * it in the sentences it refuses with, so a person reads the name they gave
     * the machine rather than whatever its operating system calls itself.
     */
    machineName: z.string().min(1).max(160),
    policy: MachineAccessPolicySchema,
    sessionId: ShellSessionIdSchema,
    type: z.literal("host.shell.session.open"),
  }),
  z.strictObject({
    ...shellFrameBase,
    reason: ShellCloseReasonSchema,
    sessionId: ShellSessionIdSchema,
    type: z.literal("host.shell.session.close"),
  }),
]);
export type HostToShellModuleMessage = z.infer<typeof HostToShellModuleMessageSchema>;

/** Everything a routing call may send, which excludes the handshake itself. */
export type RoutedHostToShellModuleMessage = Extract<
  HostToShellModuleMessage,
  { readonly type: "host.shell.session.open" | "host.shell.session.close" }
>;

export const ShellModuleToHostMessageSchema = z.discriminatedUnion("type", [
  RunnerAuxiliaryHeartbeatSchema,
  z.strictObject({
    ...shellFrameBase,
    sessionId: ShellSessionIdSchema,
    type: z.literal("runner.shell.session.opened"),
  }),
  z.strictObject({
    ...shellFrameBase,
    error: z.strictObject({
      code: z.string().min(1).max(64),
      message: z.string().min(1).max(512),
    }),
    sessionId: ShellSessionIdSchema,
    type: z.literal("runner.shell.session.rejected"),
  }),
  z.strictObject({
    ...shellFrameBase,
    /**
     * Audited requests this session produced that never reached the Host —
     * dropped by the helper, by the Runner's bounded queues, or abandoned at
     * cleanup. Any positive count becomes the one `truncated` marker the
     * history carries, so an incomplete history never looks complete.
     */
    auditDropped: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    detail: z.string().min(1).max(512).optional(),
    reason: ShellCloseReasonSchema,
    sessionId: ShellSessionIdSchema,
    type: z.literal("runner.shell.session.closed"),
  }),
  z.strictObject({
    ...shellFrameBase,
    event: ShellAuditEventSchema,
    sessionId: ShellSessionIdSchema,
    type: z.literal("runner.shell.event"),
  }),
]);
export type ShellModuleToHostMessage = z.infer<typeof ShellModuleToHostMessageSchema>;

/** Everything the module reports, which excludes the shared heartbeat. */
export type ShellModuleEvent = Exclude<
  ShellModuleToHostMessage,
  { readonly type: "runner.auxiliary.heartbeat" }
>;

/**
 * What the Host signs into the one-use credential the target presents on its
 * data socket.
 *
 * It carries the complete auxiliary fence — not just the Runner and boot, but
 * the exact connection, lease and stream the reservation named — so the data
 * socket the target opens is checked against that one stream and nothing beside
 * it. The distinct `type` marker keeps a data ticket from ever being read as an
 * auxiliary stream ticket even though the same key signs both.
 */
export const ShellDataTicketClaimsSchema = z.strictObject({
  ...RunnerAuxiliaryFrameFenceSchema.shape,
  audience: z.literal("opensteer-shell-data"),
  expiresAt: IsoDateTimeSchema,
  issuedAt: IsoDateTimeSchema,
  module: z.literal("shell"),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32,255}$/),
  sessionId: ShellSessionIdSchema,
  type: z.literal("opensteer.shell.data-ticket"),
});
export type ShellDataTicketClaims = z.infer<typeof ShellDataTicketClaimsSchema>;

/**
 * Why a caller was refused.
 *
 * Runner identity has no general platform field. The Host can observe
 * whether a machine advertises the shell module.
 */
export const ShellConnectErrorCodeSchema = z.enum([
  "device-access-off",
  "device-offline",
  "device-stopped",
  "run_invalid",
  "target_unknown",
  "target_offline",
  "module_unavailable",
  "reach_denied",
  "too_many_sessions",
]);
export type ShellConnectErrorCode = z.infer<typeof ShellConnectErrorCodeSchema>;

/** The refusal body the proxy prints verbatim, so it is a whole sentence. */
export const ShellConnectErrorSchema = z.strictObject({
  error: z.strictObject({
    code: ShellConnectErrorCodeSchema,
    machineId: DeviceRefusalContextSchema.shape.machineId.optional(),
    capability: DeviceRefusalContextSchema.shape.capability.optional(),
    message: z.string().min(1).max(512),
  }),
});
export type ShellConnectError = z.infer<typeof ShellConnectErrorSchema>;

/** One line from the ssh proxy to the Run's relay socket. */
export const ShellRelayRequestSchema = z.strictObject({ target: RunnerIdSchema });
export type ShellRelayRequest = z.infer<typeof ShellRelayRequestSchema>;

/** One line back. After `ok` the socket carries raw SSH bytes and nothing else. */
export const ShellRelayResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ message: z.string().min(1).max(512), ok: z.literal(false) }),
]);
export type ShellRelayResponse = z.infer<typeof ShellRelayResponseSchema>;

export const machineAliasMaxLength = 63;

export const MachineAliasSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

export const machineAccessMaxMachines = 32;
/** The serialized machineAccess JSON budget, well inside the primary frame. */
export const machineAccessMaxSerializedBytes = 128 * 1_024;

/**
 * Exact shape of `LiveMachineFactsSchema` from `./runner.js` (type-checked against
 * `LiveMachineFacts`). Kept local here because `runner.ts` evaluates `RunnerShellModuleSchema`
 * from this module at import time, so a value import of `./runner.js` would form an ESM cycle.
 */
const machineAccessLiveFactsSchema = z.strictObject({
  memoryTotalBytes: z
    .number()
    .int()
    .positive()
    .max(2 ** 50),
  memoryAvailableBytes: z
    .number()
    .int()
    .nonnegative()
    .max(2 ** 50),
  cpuCount: z.number().int().positive().max(65_536),
  loadAverage1m: z.number().nonnegative().max(1_000_000).optional(),
  power: z
    .strictObject({
      source: z.enum(["ac", "battery"]),
      batteryPercent: z.number().int().min(0).max(100).optional(),
    })
    .optional(),
  runningTasks: z.number().int().nonnegative(),
}) satisfies z.ZodType<LiveMachineFacts>;

export const MachineAccessRunMachineSchema = z.strictObject({
  /** Agent home folder on the Home computer, carried only on the Home's entry. */
  agentHomePath: ComputerFolderSchema.shape.path.optional(),
  alias: MachineAliasSchema,
  commands: z.boolean(),
  forwarding: z.boolean(),
  /** The macOS grant as the machine last announced it; null where none exists. */
  fullDiskAccess: z.boolean().nullable(),
  /** Present only on the Home computer's own entry. */
  home: z.literal(true).optional(),
  hostPublicKey: ShellHostPublicKeySchema,
  lastSeenAt: IsoDateTimeSchema.nullable(),
  /** Last reported live memory, CPU, power and running-task facts, when connected. */
  live: machineAccessLiveFactsSchema.optional(),
  name: z.string().min(1).max(160),
  platform: RunnerShellModuleSchema.shape.platform,
  runnerId: RunnerIdSchema,
  shares: z.array(MachineAccessShareSchema).max(machineAccessMaxShares),
  /**
   * Asleep only where a connection starts the computer, and only to a Runner with
   * `machineAccessAsleepCapability`; any other sleeping one is offline.
   */
  status: z.enum(["online", "asleep", "offline"]),
});
export type MachineAccessRunMachine = z.infer<typeof MachineAccessRunMachineSchema>;

/**
 * The Run's computer and the other computers it may reach, fixed at dispatch.
 *
 * It is a snapshot on purpose: the ssh config, the known hosts and the note in
 * the turn context are written once at Run setup, and a list that changed
 * underneath them would describe a machine the Run cannot address. Both bounds
 * are the wire contract — at most 32 entries and at most 128 KiB serialized —
 * so a Deployment full of heavily-shared machines cannot push the Run command
 * past its own size cap.
 */
export const MachineAccessRunContextSchema = z
  .strictObject({
    /** False when this Run is on a computer other than the Home computer; true or absent on the Home. */
    callerIsHome: z.boolean().optional(),
    callerMachineName: z.string().min(1).max(160),
    /** Live memory, CPU, power and running-task facts for this Run's own computer. */
    live: machineAccessLiveFactsSchema.optional(),
    machines: z.array(MachineAccessRunMachineSchema).max(machineAccessMaxMachines),
    /** Reachable computers beyond the budget, counted rather than listed. */
    omittedMachines: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .superRefine((context, issues) => {
    // The whole object, not just the list inside it: what travels in the Run
    // command is this object, so a list that fits with nothing to spare and an
    // enclosing object that does not is still over the budget.
    if (serializedByteLength(context) > machineAccessMaxSerializedBytes) {
      issues.addIssue({
        code: "custom",
        message: "Reachable machines exceed the serialized machine-access budget",
        path: [],
      });
    }
  });
export type MachineAccessRunContext = z.infer<typeof MachineAccessRunContextSchema>;

function serializedByteLength(value: unknown): number {
  let bytes = 0;
  for (const codePoint of JSON.stringify(value)) {
    const code = codePoint.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * Keeps a Run's reachable-machine list inside both budgets.
 *
 * Which machines survive is decided by name, with the Home computer kept first
 * so away Runs drop it last and the runner id breaking ties, because that is the
 * order a person reads them in and the one a Deployment that grows a machine can
 * predict; alias allocation is a separate question and stays ordered by runner id.
 * Dropping is from the end and always whole — never from the middle, and never by
 * truncating a share path or a machine's policy — until the count and the
 * serialized size both hold. The size measured is the complete `machineAccess`
 * object, including the Run computer name, caller facts and omission count,
 * because that whole object is what travels inside the Run command.
 */
export function budgetReachableMachines(
  callerMachineName: string,
  machines: readonly MachineAccessRunMachine[],
  options?: {
    readonly callerIsHome?: boolean;
    readonly live?: LiveMachineFacts;
  },
): MachineAccessRunContext {
  const eligible = [...machines].sort(
    (left, right) =>
      (left.home ? 0 : 1) - (right.home ? 0 : 1) ||
      left.name.localeCompare(right.name, "en") ||
      (left.runnerId < right.runnerId ? -1 : left.runnerId > right.runnerId ? 1 : 0),
  );
  const kept = eligible.slice(0, machineAccessMaxMachines);
  const candidate = () => ({
    ...(options?.callerIsHome !== undefined ? { callerIsHome: options.callerIsHome } : {}),
    callerMachineName,
    ...(options?.live !== undefined ? { live: options.live } : {}),
    machines: kept,
    omittedMachines: eligible.length - kept.length,
  });
  while (kept.length > 0 && serializedByteLength(candidate()) > machineAccessMaxSerializedBytes) {
    kept.pop();
  }
  return MachineAccessRunContextSchema.parse(candidate());
}

function machineAliasSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug === "" ? "computer" : slug;
}

function cutAlias(alias: string, length: number): string {
  return alias.length <= length ? alias : alias.slice(0, length).replace(/-+$/u, "");
}

/**
 * The SSH host alias each reachable computer answers to inside one Run.
 *
 * Allocation is deterministic in `runnerId` order against a single used set, so
 * two computers with the same name — or one literally named `example-mac` —
 * always land on the same aliases for the same Run input. The initial candidate
 * is cut to 63; a colliding one is retried as `<base cut to 63−len(suffix)>-N`
 * so the numbered form never grows past the limit either.
 */
export function allocateMachineAliases(
  machines: readonly { readonly name: string; readonly runnerId: RunnerId }[],
): ReadonlyMap<RunnerId, string> {
  const used = new Set<string>();
  const aliases = new Map<RunnerId, string>();
  const ordered = [...machines].sort((left, right) =>
    left.runnerId < right.runnerId ? -1 : left.runnerId > right.runnerId ? 1 : 0,
  );
  for (const machine of ordered) {
    if (aliases.has(machine.runnerId)) continue;
    const slug = machineAliasSlug(machine.name);
    let alias = cutAlias(slug, machineAliasMaxLength);
    for (let suffix = 2; used.has(alias); suffix += 1) {
      const tail = `-${suffix}`;
      alias = `${cutAlias(slug, machineAliasMaxLength - tail.length)}${tail}`;
    }
    used.add(alias);
    aliases.set(machine.runnerId, alias);
  }
  return aliases;
}

export const ShellSessionSummarySchema = z.object({
  bytesIn: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  bytesOut: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  callerMachineName: z.string().min(1).max(160),
  id: ShellSessionIdSchema,
  requestedBy: UserIdSchema,
  runId: RunIdSchema,
  startedAt: IsoDateTimeSchema,
  threadId: ThreadIdSchema,
  threadTitle: z.string().max(240),
  /**
   * The Home cut this session and is still writing its end down: no byte moves and its id
   * names nothing that can carry one again. It says nothing about whether the process on the
   * computer has exited.
   */
  ending: z.literal(true).optional(),
});
export type ShellSessionSummary = z.infer<typeof ShellSessionSummarySchema>;

export const ShellSessionHistoryEntrySchema = ShellSessionSummarySchema.extend({
  endReason: ShellCloseReasonSchema.nullable(),
  endedAt: IsoDateTimeSchema.nullable(),
  events: z.array(ShellAuditEventViewSchema).max(shellAuditEventCap + 1),
});
export type ShellSessionHistoryEntry = z.infer<typeof ShellSessionHistoryEntrySchema>;

export const ShellHistoryCursorSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/u);

export const machineAccessHistoryMaxSessions = 50;
/** How many sessions one computer serves at once, pending reservations counted. */
export const machineAccessMaxActiveSessions = 64;
/** How many sessions one Run holds at once, pending reservations counted. */
export const machineAccessMaxRunSessions = 16;

/**
 * The largest reassembled message either shell data socket accepts.
 *
 * Both ends chunk larger reads rather than growing a frame: the cap is what
 * lets a receiver refuse a hostile sender before buffering it, and it is small
 * enough that one message can never monopolise the queue budget below.
 */
export const shellDataMessageMaxBytes = 256 * 1_024;

/** Application bytes one direction may hold before its source is paused. */
export const shellDataQueueMaxBytes = 1_024 * 1_024;

/**
 * One refusal, as the thing that prints it needs it.
 *
 * Every machine-access refusal ends up in front of a person — the ssh proxy
 * prints the Host's sentence verbatim, the relay prints its own, the helper
 * prints its own — so each has to read as a sentence rather than as a fragment
 * of a stack trace. This is the one place that decides what that means, so the
 * Host, the Runner and the helper cannot drift into three punctuation rules.
 */
export function shellSentence(message: string, fallback: string): string {
  const trimmed = message.trim() || fallback.trim() || "Shell connection failed";
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}
