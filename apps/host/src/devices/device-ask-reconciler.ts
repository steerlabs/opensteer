import {
  DeviceFactsSchema,
  DeviceIdSchema,
  deriveRequestSettlement,
  deviceDriverRouting,
  devicePermissionLabel,
  harnessUsageLimitFailureCode,
  parseDesktopAppKey,
  type DeviceCapabilitySwitch,
  type DeviceId,
  type DeviceNeed,
  type DeviceNeedEvaluationState,
  type DevicePermissionKey,
  type DevicePermissionState,
  type Request,
  type RequestExternalAction,
  type RequestId,
  type RunnerId,
  type ThreadId,
  requestOrigin,
} from "@opensteer/core";
import type { DatabaseSchema, OpensteerStore } from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import { deviceAccess, type PermissionRemedyCode } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";

const maxDeviceAskDetailChars = 4_000;

/**
 * Only on-device needs that the floating Mac panel can actually act on (OS permissions,
 * app approval, Opensteer update, etc.). Switch-only needs live in Opensteer's Needs you
 * card and awake needs are already satisfied by the time a panel could show.
 */
function actionableOnDevicePanelNeeds(
  needs: readonly DeviceNeed[] | undefined,
): readonly DeviceNeed[] {
  return (needs ?? []).filter((need) => need.settledOn === "device" && need.kind !== "awake");
}

export interface DeviceAskReconcilerOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly store: Pick<
    OpensteerStore,
    "getRunnerHomeDeviceId" | "getDeviceLegacyRunnerId" | "listDeviceDrivers"
  > & {
    readonly requests: Pick<
      OpensteerStore["requests"],
      "settleDeviceNeedsForDevice" | "listPendingDeviceAsksForDevice"
    > & {
      readonly mayHavePendingDeviceAsks?: (deviceId?: DeviceId) => boolean;
    };
  };
  readonly runners: Pick<
    RunnerRegistry,
    "isRunnerConnected" | "isRunnerAsleep" | "sendDeviceAsk" | "clearDeviceAsk"
  >;
  readonly isUpdateRequired?: (runnerId: RunnerId) => boolean;
  readonly homeName: () => Promise<string>;
  readonly onSettled: () => void;
}

/**
 * Keeps pending unified device asks (`device-needs`) synchronized between the Home's
 * persisted/live state and the target device's local ask panel.
 */
export class DeviceAskReconciler {
  readonly #options: DeviceAskReconcilerOptions;
  /** Tracks every ask pushed to a live Runner so Stop/Disconnect/expiry/cancel always clears it. */
  readonly #pushed = new Map<
    RequestId,
    { readonly deviceId: DeviceId; readonly runnerId: RunnerId }
  >();

  constructor(options: DeviceAskReconcilerOptions) {
    this.#options = options;
  }

  async evaluateState(deviceId: DeviceId): Promise<{
    readonly runnerId: RunnerId | null;
    readonly state: DeviceNeedEvaluationState;
  } | null> {
    const device = await this.#options.database
      .selectFrom("devices")
      .select(["id", "platform", "accessPolicy", "facts", "removedAt"])
      .where("id", "=", deviceId)
      .executeTakeFirst();
    if (!device || device.removedAt !== null) return null;
    // The runner that speaks for the device: its own, else (a phone that is only its screen) its
    // screen helper. A phone's apps are reachable through its screen too, while its app is away:
    // an Android phone's helper serves them itself, as `deviceOnline` reads it.
    const runnerId = await this.#options.store.getDeviceLegacyRunnerId(deviceId);
    const screens = (await this.#options.store.listDeviceDrivers({ deviceId })).filter(
      ({ role }) => role === "screen" && deviceDriverRouting(role, device.platform) === "direct",
    );
    const online = [runnerId, ...screens.map((screen) => screen.runnerId)].some(
      (id) => id !== null && this.#options.runners.isRunnerConnected(id),
    );
    const asleep = runnerId ? this.#options.runners.isRunnerAsleep(runnerId) : false;
    const switches = deviceAccess(device.accessPolicy);
    const parsedFacts = DeviceFactsSchema.safeParse(device.facts);
    const facts = parsedFacts.success ? parsedFacts.data : null;

    const rules = device.accessPolicy.rules;
    const automatic =
      switches.apps && device.platform === "macos" && (rules?.apps ?? rules?.preset) === "allow";
    const connections = await this.#options.database
      .selectFrom("integrationConnections")
      .select(["computerAppKey", "integrationDefinitionId", "status"])
      .where("connectionKind", "=", "computer")
      .where("status", "in", ["connected", "paused"])
      .where((eb) =>
        runnerId
          ? eb.or([eb("deviceId", "=", deviceId), eb("runnerId", "=", runnerId)])
          : eb("deviceId", "=", deviceId),
      )
      .execute();

    const approvedBundleIds = new Set<string>();
    const pausedBundleIds = new Set<string>();
    const approvedAppKeys = new Set<string>();
    const approvedDefinitionIds = new Set<string>();
    for (const connection of connections) {
      if (connection.status === "paused") {
        if (connection.computerAppKey) pausedBundleIds.add(connection.computerAppKey.toLowerCase());
        continue;
      }
      if (connection.computerAppKey) {
        approvedBundleIds.add(connection.computerAppKey.toLowerCase());
        // A Windows or Linux app is stored by its opaque `desktopAppKey`, which an ask for it
        // names exactly (`appKey`); a Mac app by its lowercased bundle id, as before.
        const parsed = parseDesktopAppKey(connection.computerAppKey);
        if (parsed && parsed.platform !== "macos") approvedAppKeys.add(connection.computerAppKey);
      }
      if (connection.integrationDefinitionId && !connection.computerAppKey) {
        approvedDefinitionIds.add(connection.integrationDefinitionId);
      }
    }

    return {
      runnerId,
      state: {
        deviceId,
        online,
        asleep,
        switches,
        facts,
        appApprovalMode: automatic ? "automatic" : "ask",
        pausedBundleIds,
        approvedBundleIds,
        approvedAppKeys,
        approvedDefinitionIds,
        runtimeVersion: facts?.runtimeVersion ?? null,
        updateRequired:
          online && runnerId && this.#options.isUpdateRequired
            ? this.#options.isUpdateRequired(runnerId)
            : !online,
      },
    };
  }

  async reconcileDevice(deviceId: DeviceId): Promise<readonly Request[]> {
    if (this.#options.store.requests.mayHavePendingDeviceAsks?.(deviceId) === false) return [];
    const evaluated = await this.evaluateState(deviceId);
    if (!evaluated) return [];
    const { requests } = await this.#options.store.requests.settleDeviceNeedsForDevice(
      deviceId,
      evaluated.state,
    );
    if (requests.length > 0) {
      for (const request of requests) {
        const pushed = this.#pushed.get(request.id);
        this.#pushed.delete(request.id);
        if (pushed) {
          this.#options.runners.clearDeviceAsk(pushed.runnerId, request.id);
        }
      }
      this.#options.onSettled();
    }
    return requests;
  }

  async reconcileRunner(runnerId: RunnerId): Promise<readonly Request[]> {
    if (this.#options.store.requests.mayHavePendingDeviceAsks?.() === false) return [];
    const deviceId = await this.#options.store.getRunnerHomeDeviceId(runnerId);
    if (!deviceId) return [];
    return this.reconcileDevice(deviceId);
  }

  /** Reconciles every device that currently has at least one pending unified device-needs ask. */
  async reconcilePendingDevices(): Promise<void> {
    if (this.#options.store.requests.mayHavePendingDeviceAsks?.() === false) return;
    const rows = await this.#options.database
      .selectFrom("requests")
      .select(sql<string>`settlement->>'deviceId'`.as("deviceId"))
      .where("status", "=", "pending")
      .where(sql<string>`settlement->>'subjectKind'`, "=", "device-needs")
      .distinct()
      .execute();
    for (const row of rows) {
      const parsed = DeviceIdSchema.safeParse(row.deviceId);
      if (parsed.success) await this.reconcileDevice(parsed.data);
    }
  }

  /**
   * Called on Runner connect/wake: first settles any asks that waking or updated facts
   * already satisfied, then replays remaining on-device asks to the device's panel.
   */
  async onRunnerRegistered(runnerId: RunnerId): Promise<void> {
    if (this.#options.store.requests.mayHavePendingDeviceAsks?.() === false) return;
    const deviceId = await this.#options.store.getRunnerHomeDeviceId(runnerId);
    if (!deviceId) return;
    if (this.#options.store.requests.mayHavePendingDeviceAsks?.(deviceId) === false) return;
    await this.reconcileDevice(deviceId);
    const pending = await this.#options.store.requests.listPendingDeviceAsksForDevice(deviceId);
    if (pending.length === 0) return;
    const homeName = await this.#options.homeName();
    for (const request of pending) {
      // Never send a connected-agent or connection-lineage Request out over host.device.ask
      // (Rule 3). The panel names the task that asks: an ask in no task is answered in Opensteer.
      const threadId = request.originatingThreadId;
      if (!threadId || (await this.#isInConnectionLineage(request, threadId))) continue;
      const settlement = deriveRequestSettlement(request);
      const panelNeeds = actionableOnDevicePanelNeeds(settlement.needs);
      if (panelNeeds.length === 0) continue;
      const detail = request.presentation.detail?.slice(0, maxDeviceAskDetailChars);
      const sent = this.#options.runners.sendDeviceAsk(runnerId, {
        requestId: request.id,
        threadId,
        homeName,
        title: request.presentation.title,
        ...(detail ? { detail } : {}),
        needs: panelNeeds,
      });
      if (sent) this.#pushed.set(request.id, { deviceId, runnerId });
    }
  }

  async pushDeviceAsk(deviceId: DeviceId, request: Request): Promise<void> {
    const threadId = request.originatingThreadId;
    if (!threadId || (await this.#isInConnectionLineage(request, threadId))) return;
    const runnerId = await this.#options.store.getDeviceLegacyRunnerId(deviceId);
    if (!runnerId || !this.#options.runners.isRunnerConnected(runnerId)) return;
    const settlement = deriveRequestSettlement(request);
    const panelNeeds = actionableOnDevicePanelNeeds(settlement.needs);
    if (panelNeeds.length === 0) return;
    const homeName = await this.#options.homeName();
    const detail = request.presentation.detail?.slice(0, maxDeviceAskDetailChars);
    const sent = this.#options.runners.sendDeviceAsk(runnerId, {
      requestId: request.id,
      threadId,
      homeName,
      title: request.presentation.title,
      ...(detail ? { detail } : {}),
      needs: panelNeeds,
    });
    if (sent) this.#pushed.set(request.id, { deviceId, runnerId });
  }

  /**
   * Authoritative Rule 3 guard: returns true if the Request originated directly from a
   * connected agent or from any Run, Trigger Occurrence, Watch Activation, or Thread
   * inside a connected agent's lineage.
   */
  async #isInConnectionLineage(request: Request, threadId: ThreadId): Promise<boolean> {
    if (requestOrigin(request).kind === "agent") return true;
    const thread = await this.#options.database
      .selectFrom("threads")
      .select("originConnectionId")
      .where("id", "=", threadId)
      .executeTakeFirst();
    if (!thread || thread.originConnectionId != null) return true;
    if (request.originatingRunId) {
      const run = await this.#options.database
        .selectFrom("runs")
        .select("connectionId")
        .where("id", "=", request.originatingRunId)
        .executeTakeFirst();
      if (!run || run.connectionId != null) return true;
    }
    if (request.originatingOccurrenceId) {
      const occurrence = await this.#options.database
        .selectFrom("triggerOccurrences")
        .select("connectionId")
        .where("id", "=", request.originatingOccurrenceId)
        .executeTakeFirst();
      if (!occurrence || occurrence.connectionId != null) return true;
    }
    if (request.originatingWatchActivationId) {
      const activation = await this.#options.database
        .selectFrom("triggerWatchActivations")
        .select("connectionId")
        .where("id", "=", request.originatingWatchActivationId)
        .executeTakeFirst();
      if (!activation || activation.connectionId != null) return true;
    }
    return false;
  }

  async clearDeviceAsk(_deviceId: DeviceId, requestId: RequestId): Promise<void> {
    const pushed = this.#pushed.get(requestId);
    if (!pushed) return;
    this.#pushed.delete(requestId);
    this.#options.runners.clearDeviceAsk(pushed.runnerId, requestId);
  }

  /**
   * Clears any previously pushed device asks whose Request is no longer pending
   * (e.g. cancelled via Stop, Disconnect, archive, withdrawal, or deadline expiry).
   * O(1) with zero queries when no device ask is currently pushed.
   */
  async pruneSettledPushedAsks(): Promise<void> {
    if (this.#pushed.size === 0) return;
    const entries = [...this.#pushed.entries()];
    const stillPending = await this.#options.database
      .selectFrom("requests")
      .select("id")
      .where(
        "id",
        "in",
        entries.map(([id]) => id),
      )
      .where("status", "=", "pending")
      .execute();
    const pendingSet = new Set(stillPending.map((row) => row.id));
    for (const [requestId, target] of entries) {
      if (pendingSet.has(requestId)) continue;
      this.#pushed.delete(requestId);
      this.#options.runners.clearDeviceAsk(target.runnerId, requestId);
    }
  }
}

const signedOutFailureCodes = new Set([
  "authentication_required",
  "auth_required",
  "auth_expired",
  "cursor_authentication",
  "unauthenticated",
  "unauthorized",
  "token_expired",
  "session_expired",
  "invalid_api_key",
  "not_signed_in",
]);

const signedOutMessagePattern =
  /(not signed in|not logged in|not authenticated|sign in to (?:use )?(?:claude|codex|cursor|grok|muse|antigravity|opencode|pi)\b|sign this opencode account in again|antigravity requires google authentication|authentication required|authentication_error|invalid api key|api key is invalid|no api key found|(?:needs|rejected) (?:an |the )?api key)/iu;

/**
 * Classifies an AI engine Run failure into a Home-originated auth ask (`signed-out`),
 * or `null` for usage limits and ordinary task/tool/network failures.
 *
 * Usage limits are transient capacity states handled via structured `usageLimitResetAt`
 * and `UsageLimitRecoveryService` rather than blocking `person.question` Requests.
 * Intentionally avoids generic phrases like `oauth expired` or `session expired` so a
 * plugin or website error reported inside a Run never opens an AI engine sign-in ask.
 */
export function classifyHomeAuthFailure(code: string, message: string): "signed-out" | null {
  if (code === harnessUsageLimitFailureCode) return null;
  const normalizedCode = code.trim().toLowerCase().replaceAll("-", "_");
  // Older ACP Runners replaced the refusal code at both session start and prompt time.
  if (
    signedOutFailureCodes.has(normalizedCode) ||
    signedOutMessagePattern.test(message) ||
    message.endsWith("Sign in to this agent in AI settings.") ||
    message.endsWith("Enter an API key in AI settings before starting this agent.")
  ) {
    return "signed-out";
  }
  return null;
}

export interface InferredDeviceAsk {
  readonly deviceId: DeviceId;
  readonly deviceName: string;
  readonly needs: readonly DeviceNeed[];
  readonly title: string;
  readonly externalAction?: RequestExternalAction;
}

/**
 * Infers structured unmet DeviceNeeds from a live device refusal (`device-asleep`,
 * `device-access-off`, `permission_required` / `permission-required`,
 * `update_required` / `incompatible-version`) so a tool call can open one unified
 * ask and hold in-place.
 */
export function inferDeviceNeedsFromError(input: {
  readonly code: string;
  readonly message: string;
  readonly machineId?: string | undefined;
  readonly deviceName?: string | undefined;
  readonly capability?: string | undefined;
  readonly platform?: "macos" | "android" | "ios" | "linux" | "windows" | undefined;
  readonly permission?: DevicePermissionKey | undefined;
  /** The driver's structured remedy; when present nothing reads the sentence. */
  readonly remedyCode?: PermissionRemedyCode | undefined;
  readonly permissionState?: DevicePermissionState | undefined;
  readonly minVersion?: string | undefined;
}): InferredDeviceAsk | null {
  const parsedId = DeviceIdSchema.safeParse(input.machineId);
  if (!parsedId.success) return null;
  const deviceId = parsedId.data;
  const deviceName = input.deviceName?.trim() || "your device";
  switch (input.code) {
    case "device-asleep":
      return {
        deviceId,
        deviceName,
        title: `Waiting for ${deviceName}`,
        needs: [{ kind: "awake", deviceId, deviceName, settledOn: "device" }],
      };
    case "device-access-off": {
      const capability: DeviceCapabilitySwitch =
        input.capability === "browser" || input.capability === "files" ? input.capability : "apps";
      const label =
        capability === "browser" ? "Browser" : capability === "files" ? "Files" : "Apps";
      return {
        deviceId,
        deviceName,
        title: `Turn on ${label} on ${deviceName}`,
        needs: [{ kind: "switch", deviceId, deviceName, capability, settledOn: "any-client" }],
      };
    }
    case "permission_required":
    case "permission-required": {
      // A Windows or Linux driver names what it needs as a code. Only a macOS grant becomes a
      // System Settings ask; anything else (an elevated window, a declined portal, a secure
      // desktop) is the driver's own sentence, relayed as it is, never a Mac grant's name.
      const structured =
        input.permission === undefined && input.remedyCode !== undefined
          ? macPermissionForRemedy(input.remedyCode)
          : undefined;
      if (structured === null) return null;
      if (
        structured === undefined &&
        input.permission === undefined &&
        (input.platform === "windows" || input.platform === "linux")
      )
        return null;
      const lower = input.message.toLowerCase();
      // The sentence is read only for an older Mac, which names no code.
      const permission: DevicePermissionKey =
        input.permission ??
        structured ??
        (input.platform === "android" || lower.includes("phone settings")
          ? "android-accessibility"
          : lower.includes("screen recording")
            ? "screen-recording"
            : lower.includes("full disk access")
              ? "full-disk-access"
              : lower.includes("automation")
                ? "automation"
                : "accessibility");
      const state: DevicePermissionState =
        input.permissionState ??
        (/restart|reopen/u.test(lower)
          ? "needs_restart"
          : /toggle off|stale/u.test(lower)
            ? "stale"
            : "denied");
      const permLabel = devicePermissionLabel(permission);
      return {
        deviceId,
        deviceName,
        title: `Allow ${permLabel} on ${deviceName}`,
        needs: [
          {
            kind: "os-permission",
            deviceId,
            deviceName,
            permission,
            state,
            settledOn: "device",
          },
        ],
        externalAction:
          state === "needs_restart"
            ? { kind: "restart-app", label: "Restart Opensteer" }
            : {
                kind: "open-system-settings",
                label: "Open System Settings",
                pane: permission,
              },
      };
    }
    case "update_required":
    case "incompatible-version":
      return {
        deviceId,
        deviceName,
        title: `Update Opensteer on ${deviceName}`,
        needs: [
          {
            kind: "update",
            deviceId,
            deviceName,
            ...(input.minVersion ? { minVersion: input.minVersion } : {}),
            settledOn: "device",
          },
        ],
      };
    default:
      return null;
  }
}

/** The macOS grant a structured remedy names, or null for a remedy that is not one. */
function macPermissionForRemedy(code: PermissionRemedyCode): DevicePermissionKey | null {
  switch (code) {
    case "macos-screen-recording":
      return "screen-recording";
    case "macos-accessibility":
      return "accessibility";
    case "macos-full-disk-access":
      return "full-disk-access";
    case "macos-automation":
      return "automation";
    default:
      return null;
  }
}
