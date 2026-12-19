import {
  DeviceFactsSchema,
  DeviceIdSchema,
  deviceDriverRouting,
  harnessUsageLimitFailureCode,
  parseDesktopAppKey,
  type DeviceId,
  type DeviceNeedEvaluationState,
  type Request,
  type RunnerId,
} from "@opensteer/core";
import type { DatabaseSchema, OpensteerStore } from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import { deviceAccess } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";

/** How often a device is read again while a person may be at it, and once they likely are not. */
const lookIntervalMs = 5_000;
const idleLookIntervalMs = 60_000;
/** How long after a Request opens a person is likely still turning it on. */
const attendedMs = 10 * 60_000;

export interface DeviceAskReconcilerOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly store: Pick<
    OpensteerStore,
    "getRunnerHomeDeviceId" | "getDeviceLegacyRunnerId" | "listDeviceDrivers"
  > & {
    readonly requests: Pick<OpensteerStore["requests"], "settleDeviceNeedsForDevice"> & {
      readonly mayHavePendingDeviceAsks?: (deviceId?: DeviceId) => boolean;
    };
  };
  readonly runners: Pick<RunnerRegistry, "isRunnerConnected" | "isRunnerAsleep" | "lookAtDevices">;
  readonly isUpdateRequired?: (runnerId: RunnerId) => boolean;
  readonly onSettled: () => void;
  readonly onError: (error: unknown) => void;
}

/** Answers pending `device-needs` Requests from what the Home and their devices now say. */
export class DeviceAskReconciler {
  readonly #options: DeviceAskReconcilerOptions;
  #timer: NodeJS.Timeout | undefined;
  /** The look under way, or the last one: only it plans the next. */
  #looks = 0;
  readonly #forced = new Set<DeviceId>();
  #closed = false;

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
    if (requests.length > 0) this.#options.onSettled();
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
   * Reads each device again while a Request waits on one of its permissions. macOS announces no
   * change of them, and a person can turn one on in System Settings without Opensteer seeing it.
   */
  watch(forceDeviceId?: DeviceId): void {
    if (forceDeviceId) this.#forced.add(forceDeviceId);
    void this.#look(false);
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  /**
   * One read of every such device. A device stays silent when nothing changed since it last spoke,
   * so a Request opened just after it said so is answered here, from a read newer than the Request.
   */
  async #look(answer = true): Promise<void> {
    clearTimeout(this.#timer);
    const look = ++this.#looks;
    let next: number | null = lookIntervalMs;
    try {
      const rows = await this.#waitingOnPermissions();
      const active: typeof rows = [];
      for (const row of rows) {
        if (answer) await this.reconcileDevice(row.deviceId);
        if (this.#options.store.requests.mayHavePendingDeviceAsks?.(row.deviceId) === false)
          continue;
        active.push(row);
        const force = this.#forced.delete(row.deviceId);
        const runnerId = await this.#options.store.getDeviceLegacyRunnerId(row.deviceId);
        if (runnerId) {
          if (force) this.#options.runners.lookAtDevices(runnerId, { force: true });
          else this.#options.runners.lookAtDevices(runnerId);
        }
      }
      if (active.length === 0) next = null;
      else if (
        Date.now() - Math.max(...active.map(({ askedAt }) => askedAt.getTime())) >=
        attendedMs
      )
        next = idleLookIntervalMs;
    } catch (error) {
      this.#options.onError(error);
    }
    if (next === null || this.#closed || look !== this.#looks) return;
    this.#timer = setTimeout(() => void this.#look(), next);
    this.#timer.unref();
  }

  async #waitingOnPermissions() {
    const rows = await this.#options.database
      .selectFrom("requests")
      .select([
        sql<string>`settlement->>'deviceId'`.as("deviceId"),
        (eb) => eb.fn.max("createdAt").as("askedAt"),
      ])
      .where("status", "=", "pending")
      .where(sql<string>`settlement->>'subjectKind'`, "=", "device-needs")
      .where(sql<boolean>`settlement->'needs' @> '[{"kind":"os-permission"}]'::jsonb`)
      .groupBy(sql`settlement->>'deviceId'`)
      .execute();
    return rows.flatMap(({ deviceId, askedAt }) => {
      const parsed = DeviceIdSchema.safeParse(deviceId);
      return parsed.success ? [{ deviceId: parsed.data, askedAt }] : [];
    });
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
