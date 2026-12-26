import { classifyClientFailure, clientEndpointUnavailable } from "@opensteer/client/connections";
import {
  isHostRefusal,
  mutationIdempotencyKey,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import type { DeviceInitialAccess } from "@opensteer/protocol";
import type {
  IphoneAppsBridge,
  IphoneAppsIssue,
  IphoneAppsSnapshot,
  IphoneFeature,
  IphonePendingLeave,
} from "../platform/iphone-apps-types.js";
import type {
  IphoneAppsLeaving,
  IphoneAppsOwner,
  IphoneAppsStopped,
  IphoneLeaveOutcome,
} from "./owner.js";
import { phoneKeepsScreen } from "./phone-kept.js";
import type { PhoneSetupFile, PhoneSetupProgress, PhoneSetups } from "../phone-setup/setup-file.js";

export type NativePhoneEnrollment = (input: {
  readonly access?: DeviceInitialAccess;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly name: string;
}) => Promise<{ readonly enrollmentId: string }>;

/** Sends a persisted self-leave to the Host it names; it never needs a session. */
export type DeliverLeave = (leave: IphonePendingLeave) => Promise<LeaveDelivery>;
/** `refused`: that Host will never accept this proof. */
export type LeaveDelivery = "refused" | "removed" | "unreachable";

/**
 * This phone as a device of one Opensteer, as the mobile app drives it.
 *
 * The native module owns execution, keys and OS prompts; this owns when to
 * ask it for what. It keeps exactly one Deployment — the one the iPhone was
 * added to — independent of whichever Deployment is open, so navigating never
 * stops or moves it. Every operation that crosses an await carries the
 * generation it started in: stopping the iPhone advances it, and an outcome
 * from an older generation changes nothing.
 */
export class IphoneAppsController {
  readonly owner: IphoneAppsOwner;

  readonly #bridge: IphoneAppsBridge;
  readonly #enrollNative: NativePhoneEnrollment | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #timing: IphoneAppsTiming;
  /** Waiters re-check themselves when the generation advances. */
  readonly #wakers = new Set<() => void>();
  /** The last native prompt or picker; the next waits for it, since iOS doesn't queue them. */
  #iosTurn: Promise<unknown> = Promise.resolve();
  readonly #detachBridge: () => void;

  #adding: { readonly deploymentId: string; readonly outcome: Promise<IphoneAddOutcome> } | null =
    null;
  #detachHost: (() => void) | null = null;
  #disposed = false;
  #generation = 0;
  #host: IphoneAppsHost | null = null;
  #hostGeneration = 0;
  /**
   * The leaves their Home has not heard of, by runner, for the person to know until it has. A leave
   * outlives the app, so one is told again after a restart. Null once dismissed.
   */
  readonly #untold = new Map<string, IphoneAppsNotice | null>();
  #removedFrom: IphoneAppsState["removedFrom"] = null;
  readonly #removedListeners = new Set<(deploymentId: string) => void>();
  readonly #deliverLeave: DeliverLeave;
  /** Signed leaves on their way, and those their Home took, by runner. */
  readonly #delivering = new Map<string, Promise<LeaveDelivery>>();
  readonly #delivered = new Set<string>();
  /** Host clients this controller held and no longer does; a setup never enrols through one. */
  readonly #detachedClients = new WeakSet<HostClient>();
  /** The session bound to this phone's runner, per Deployment, as the Host last confirmed. */
  readonly #bound = new Map<string, string>();
  #binding: string | null = null;
  #bindingAttempts = 0;
  #signInRequired = false;
  #bindingRetry: ReturnType<typeof setTimeout> | null = null;
  #retargetChecked = -1;
  #state: IphoneAppsState;
  readonly #setupFile: PhoneSetupFile | null;
  #phoneSetups: PhoneSetups = {};
  #setupsLoaded: boolean;
  #setupWrite: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly bridge: IphoneAppsBridge;
    readonly timing?: Partial<IphoneAppsTiming>;
    readonly enrollNative?: NativePhoneEnrollment;
    readonly deliverLeave: DeliverLeave;
    readonly setupFile?: PhoneSetupFile;
  }) {
    this.#setupFile = options.setupFile ?? null;
    this.#setupsLoaded = this.#setupFile === null;
    this.#bridge = options.bridge;
    this.#deliverLeave = options.deliverLeave;
    this.#enrollNative = options.enrollNative;
    this.#timing = { ...defaultTiming, ...options.timing };
    this.#observe(options.bridge.getSnapshot());
    this.#state = this.#derive(options.bridge.getSnapshot());
    this.owner = {
      enrolledDeploymentId: () =>
        this.#bridge.getSnapshot().enrollment?.deploymentId ?? this.#adding?.deploymentId ?? null,
      leaving: () => this.#leaving(),
      stop: () => this.#stop(),
      tellHost: (stopped) => this.#tellHost(stopped),
      automaticSignInAllowed: () => this.#bridge.getSnapshot().lifecycleReady !== false,
      removedDeploymentId: () => this.#removedFrom?.deploymentId ?? null,
      sessionBound: (deploymentId) => {
        const bound = this.#bound.get(deploymentId);
        if (bound === undefined) return false;
        const sessionId =
          this.#host?.deploymentId === deploymentId
            ? this.#host.hostClient.getSnapshot().sessionId
            : undefined;
        return sessionId === undefined || sessionId === bound;
      },
      onRemoved: (listener) => {
        this.#removedListeners.add(listener);
        return () => this.#removedListeners.delete(listener);
      },
    };
    this.#detachBridge = options.bridge.subscribe((snapshot) => {
      const removed = this.#observe(snapshot);
      // Before anyone signs this phone out for it: a screen says it was removed, never signed out.
      this.#publish();
      if (removed !== null) for (const listener of this.#removedListeners) listener(removed);
      this.#maybeRetarget();
      this.#maybeBind();
    });
  }

  getState = (): IphoneAppsState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  async load(): Promise<void> {
    const setups = (await this.#setupFile?.read()) ?? {};
    if (this.#disposed) return;
    this.#phoneSetups = setups;
    this.#setupsLoaded = true;
    this.#publish();
    void this.retryLeave();
  }

  async savePhoneSetup(deploymentId: string, progress: PhoneSetupProgress | null): Promise<void> {
    if (!this.#setupsLoaded) throw new IphoneStop("This phone's setup has not loaded yet.");
    const write = this.#setupWrite.then(async () => {
      const next = { ...this.#phoneSetups };
      if (progress === null) delete next[deploymentId];
      else next[deploymentId] = progress;
      await this.#setupFile?.write(next);
      this.#phoneSetups = next;
      this.#publish();
    });
    this.#setupWrite = write.catch(() => undefined);
    await write;
  }

  /** A leave persisted before a restart or while offline goes out again; it never needs a session. */
  async retryLeave(): Promise<LeaveDelivery | null> {
    const outcomes = await Promise.all(this.#pendingLeaves().map((leave) => this.#deliver(leave)));
    return outcomes.find((outcome) => outcome !== "removed") ?? outcomes[0] ?? null;
  }

  #pendingLeaves(): readonly IphonePendingLeave[] {
    return this.#bridge.getSnapshot().pendingLeaves ?? [];
  }

  /**
   * "Set up again" after the Host removed this phone: the removed screen
   * clears, and only then may this Deployment sign in or set up again.
   */
  async clearRemoved(): Promise<void> {
    await this.#bridge.clearRemoved();
    this.#removedFrom = null;
    this.#publish();
  }

  /**
   * The Deployment open on this phone, whose session can read where the Deployment is now.
   * Opening another Deployment never stops or moves the iPhone.
   */
  attachHost(host: IphoneAppsHost | null): void {
    if (
      host?.deploymentId === this.#host?.deploymentId &&
      host?.hostClient === this.#host?.hostClient
    ) {
      return;
    }
    this.#detachHost?.();
    if (this.#host !== null && this.#host.hostClient !== host?.hostClient)
      this.#detachedClients.add(this.#host.hostClient);
    if (host !== null) this.#detachedClients.delete(host.hostClient);
    this.#host = host;
    this.#bindingAttempts = 0;
    if (this.#bindingRetry !== null) clearTimeout(this.#bindingRetry);
    this.#bindingRetry = null;
    this.#detachHost = host?.hostClient.subscribe(() => this.#maybeBind()) ?? null;
    this.#hostGeneration += 1;
    this.#publish();
    this.#maybeRetarget();
    this.#maybeBind();
    void this.retryLeave();
  }

  /**
   * Adds this iPhone to a Deployment: one prepared identity, up to three
   * enrollments, each retired at the Host before its replacement is minted.
   */
  add(input: {
    readonly deploymentId: string;
    readonly hostClient: HostClient;
    readonly name: string;
    /** What agents may use until setup's own choices are saved. */
    readonly access?: DeviceInitialAccess;
  }): Promise<IphoneAddOutcome> {
    // A setup that outlived its attachment (a sign-out detached it while the setup saved its
    // draft) never enrols through it.
    if (
      this.#detachedClients.has(input.hostClient) &&
      this.#host?.hostClient !== input.hostClient
    ) {
      return Promise.resolve(failed("failed"));
    }
    const snapshot = this.#bridge.getSnapshot();
    if (!snapshot.supported) return Promise.resolve(failed("failed"));
    const held = snapshot.enrollment;
    if (held !== null && held.deploymentId !== input.deploymentId) {
      return Promise.resolve(failed("enrolled-elsewhere"));
    }
    if (held?.state === "enrolled") {
      return Promise.resolve({ kind: "added", runnerId: held.runnerId });
    }
    if (this.#adding !== null) {
      return this.#adding.deploymentId === input.deploymentId
        ? this.#adding.outcome
        : Promise.resolve(failed("enrolled-elsewhere"));
    }
    const uncertain = held?.state === "pending" && held.enrollmentId === null ? this.#stop() : null;
    const generation = this.#generation;
    const attempt =
      uncertain === null
        ? this.#addNow(input, generation)
        : this.#tellHost(uncertain).then((outcome) =>
            generation !== this.#generation
              ? superseded
              : outcome === "removed"
                ? this.#addNow(input, generation)
                : failed("host-unreachable"),
          );
    const outcome = attempt.finally(() => {
      if (this.#adding?.outcome !== outcome) return;
      this.#adding = null;
      this.#publish();
    });
    this.#adding = { deploymentId: input.deploymentId, outcome };
    if (this.#removedFrom !== null) void this.clearRemoved();
    this.#publish();
    return outcome;
  }

  /** iOS's own question for one feature, from a tap. */
  async requestPermission(feature: IphoneFeature): Promise<void> {
    await this.#askIos(() => this.#bridge.requestPermission(feature));
  }

  /** iOS's picker for the contacts or photos it shares, from a tap. */
  async chooseShared(feature: "contacts" | "photos"): Promise<void> {
    await this.#askIos(() =>
      feature === "contacts" ? this.#bridge.chooseContacts() : this.#bridge.choosePhotos(),
    );
  }

  /** Stops this iPhone at once, then tells the Host while this phone can. */
  async remove(): Promise<void> {
    const stopped = this.#stop();
    if (stopped !== null) await this.#tellHost(stopped);
  }

  dismissNotice(): void {
    for (const runnerId of this.#untold.keys()) this.#untold.set(runnerId, null);
    this.#publish();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#bindingRetry !== null) clearTimeout(this.#bindingRetry);
    this.#generation += 1;
    this.#detachBridge();
    this.#detachHost?.();
    for (const wake of this.#wakers) wake();
    this.#listeners.clear();
  }

  async #addNow(
    input: {
      readonly access?: DeviceInitialAccess;
      readonly deploymentId: string;
      readonly hostClient: HostClient;
      readonly name: string;
    },
    generation: number,
  ): Promise<IphoneAddOutcome> {
    const current = () => generation === this.#generation;
    // Sign-out can finish offline. Clear its Host-side device before adding this phone again.
    const leaves = this.#pendingLeaves().filter(
      ({ deploymentId }) => deploymentId === input.deploymentId,
    );
    if (leaves.length > 0) {
      const outcomes = await Promise.all(leaves.map((leave) => this.#deliver(leave)));
      if (!current()) return superseded;
      if (outcomes.some((outcome) => outcome !== "removed")) return failed("host-unreachable");
    }
    let mintKey: string;
    let runnerId: string;
    let publicKeyPem: string;
    try {
      ({ mintKey, runnerId, publicKeyPem } = await this.#bridge.prepare({
        deploymentId: input.deploymentId,
      }));
    } catch (error) {
      if (!current()) return superseded;
      const code = bridgeErrorCode(error);
      return failed(code === "enrolled-elsewhere" || code === "webview-outdated" ? code : "failed");
    }
    let resumed = this.#bridge.getSnapshot().enrollment;
    for (let attempt = 1; ; attempt += 1) {
      if (!current()) return superseded;
      let minted: Pick<Minted, "enrollmentId">;
      try {
        if (resumed?.state === "pending" && resumed.enrollmentId) {
          minted = { enrollmentId: resumed.enrollmentId };
          resumed = null;
        } else if (this.#enrollNative !== undefined) {
          minted = await this.#enrollNative(input);
        } else {
          const target = unwrapRpcResult(await input.hostClient.rpc["agentPhone.target.get"]({}));
          if (!current()) return superseded;
          if (target.deploymentId !== input.deploymentId) return failed("host-mismatch");
          await this.#bridge.beginIssuance({ pairing: target, devicesV1: true, name: input.name });
          if (!current()) return superseded;
          const enrollment = await mint(input.hostClient, {
            mintKey,
            preparedIdentity: { runnerId, publicKeyPem },
            name: input.name,
            ...(input.access === undefined ? {} : { access: input.access }),
          });
          if (!current()) return superseded;
          if (enrollment.pairing.deploymentId !== input.deploymentId)
            return failed("host-mismatch");
          try {
            await this.#bridge.enroll({
              enrollmentId: enrollment.enrollmentId,
              enrollmentToken: enrollment.token,
              expiresAt: enrollment.expiresAt,
              name: input.name,
              pairing: enrollment.pairing,
            });
          } catch (error) {
            if (!current()) return superseded;
            return failed(
              bridgeErrorCode(error) === "wrong-deployment" ? "host-mismatch" : "failed",
            );
          }
          minted = enrollment;
        }
      } catch (error) {
        return current() ? { failure: mintFailure(error), kind: "failed" } : superseded;
      }
      if (!current()) return superseded;
      const settled = await this.#waitFor(
        (snapshot): "added" | IphoneAppsIssue | undefined =>
          snapshot.issue ??
          (snapshot.enrollment?.state === "enrolled" && snapshot.connection === "online"
            ? "added"
            : undefined),
        this.#timing.enrollWaitMs,
        generation,
      );
      if (settled === "superseded") return superseded;
      if (settled === "added") {
        const enrolled = this.#bridge.getSnapshot().enrollment;
        return enrolled === null ? superseded : { kind: "added", runnerId: enrolled.runnerId };
      }
      // The iPhone keeps its pending identity and may still finish later.
      if (settled === "timeout") return failed("failed");
      if (settled !== "enrollment-expired" && settled !== "enrollment-refused") {
        return {
          failure: issueFailure(settled),
          kind: "failed",
        };
      }
      // Only discard the token if it never created a Runner. A consumed token
      // can still recover the same identity if its welcome was lost.
      try {
        const retired = await input.hostClient.dispatch({
          enrollmentId: minted.enrollmentId,
          idempotencyKey: mutationIdempotencyKey("iphone-enrollment-retire"),
          type: "runner.enrollment.retire",
        });
        if (!current()) return superseded;
        if (retired.type !== "runner.enrollment.retire") return failed("failed");
        if (retired.state === "consumed") return { failure: issueFailure(settled), kind: "failed" };
        ({ mintKey } = await this.#bridge.discardPendingEnrollment());
      } catch (error) {
        return current() ? { failure: mintFailure(error), kind: "failed" } : superseded;
      }
      if (attempt >= maxEnrollments) return failed("too-long");
    }
  }

  #fence(): Fence {
    const generation = this.#generation;
    const hostGeneration = this.#hostGeneration;
    return {
      current: () => generation === this.#generation && hostGeneration === this.#hostGeneration,
      generation,
    };
  }

  /**
   * Every iOS permission prompt and picker goes through here, one at a time.
   */
  #askIos<T>(ask: () => Promise<T>): Promise<T> {
    const turn = this.#iosTurn.then(ask, ask);
    this.#iosTurn = turn.catch(() => undefined);
    return turn;
  }

  /** What `#stop` would take, read without stopping: only a phone with an enrollment holds any. */
  #leaving(): IphoneAppsLeaving | null {
    const enrollment = this.#bridge.getSnapshot().enrollment;
    if (enrollment === null) return null;
    const { deploymentId, runnerId, state } = enrollment;
    const host = this.#host?.deploymentId === deploymentId ? this.#host.hostClient : null;
    const screen =
      host === null || state !== "enrolled"
        ? undefined
        : phoneKeepsScreen(host.getSnapshot().machines, runnerId);
    return { deploymentId, ...(screen === undefined ? {} : { screen }) };
  }

  #stop(): IphoneAppsStopped | null {
    const before = this.#bridge.getSnapshot();
    const enrollment = before.enrollment;
    const adding = this.#adding?.deploymentId ?? null;
    if (enrollment === null && adding === null) return null;
    this.#generation += 1;
    this.#adding = null;
    const left = this.#bridge.leave();
    for (const wake of this.#wakers) wake();
    const deploymentId = enrollment?.deploymentId ?? left.deploymentId ?? adding;
    const sessionBound = deploymentId !== null && this.owner.sessionBound(deploymentId);
    if (deploymentId !== null) this.#bound.delete(deploymentId);
    this.#publish();
    if (deploymentId === null) return null;
    return {
      deploymentId,
      deploymentName: enrollment?.deploymentName ?? null,
      name: enrollment?.name ?? before.deviceName,
      runnerId: left.leave === "persisted" ? left.runnerId : null,
      sessionBound,
    };
  }

  /**
   * Delivers a pending leave, one delivery at a time: a second ask shares the one under way, and
   * one already delivered only finishes its record here.
   */
  #deliver(pending: IphonePendingLeave): Promise<LeaveDelivery> {
    const { deploymentId, runnerId } = pending;
    const running = this.#delivering.get(runnerId);
    if (running !== undefined) return running;
    const delivery = (async (): Promise<LeaveDelivery> => {
      const outcome = this.#delivered.has(runnerId) ? "removed" : await this.#sendLeave(pending);
      if (outcome !== "removed") {
        // Refused, opening the app again would not finish it.
        if (outcome === "unreachable" && !this.#untold.has(runnerId)) {
          const name = this.#bridge.getSnapshot().deviceName;
          this.#untold.set(runnerId, { deploymentId, deploymentName: null, name });
          this.#publish();
        }
        return outcome;
      }
      this.#delivered.add(runnerId);
      await this.#bridge.completeLeave({ runnerId }).catch(() => undefined);
      if (this.#untold.delete(runnerId)) this.#publish();
      return outcome;
    })().finally(() => this.#delivering.delete(runnerId));
    this.#delivering.set(runnerId, delivery);
    return delivery;
  }

  /** The signed leave goes to the address its Home had, then to the one it has now if it moved. */
  async #sendLeave(pending: IphonePendingLeave): Promise<LeaveDelivery> {
    const send = async (leave: IphonePendingLeave): Promise<LeaveDelivery> =>
      (await withDeadline(
        this.#deliverLeave(leave).catch((): LeaveDelivery => "unreachable"),
        this.#timing.revokeMs,
      )) ?? "unreachable";
    const outcome = await send(pending);
    const host = this.#host;
    if (
      outcome === "removed" ||
      !pending.hostInstanceId ||
      host?.deploymentId !== pending.deploymentId
    )
      return outcome;
    const target = await withDeadline(
      host.hostClient.rpc["agentPhone.target.get"]({}).catch(() => null),
      this.#timing.revokeMs,
    );
    return target?.ok &&
      target.data.deploymentId === pending.deploymentId &&
      target.data.hostInstanceId === pending.hostInstanceId &&
      target.data.hostUrl !== pending.hostUrl
      ? send({ ...pending, hostUrl: target.data.hostUrl })
      : outcome;
  }

  #maybeBind(): void {
    const host = this.#host;
    const enrollment = this.#bridge.getSnapshot().enrollment;
    if (
      this.#disposed ||
      host === null ||
      enrollment?.state !== "enrolled" ||
      host.deploymentId !== enrollment.deploymentId ||
      host.hostClient.getSnapshot().session !== "authenticated"
    ) {
      return;
    }
    const snapshot = host.hostClient.getSnapshot();
    const bound = this.#bound.get(host.deploymentId);
    if (bound && (snapshot.sessionId === undefined || snapshot.sessionId === bound)) return;
    if (bound && snapshot.sessionId !== undefined) this.#bound.delete(host.deploymentId);
    const at = `${this.#hostGeneration}:${enrollment.runnerId}:${snapshot.sessionId ?? ""}`;
    if (this.#binding === at) return;
    if (this.#bindingRetry !== null) clearTimeout(this.#bindingRetry);
    this.#bindingRetry = null;
    this.#binding = at;
    this.#bindingAttempts += 1;
    const fence = this.#fence();
    let linkedElsewhere = false;
    void (async () => {
      const listed = await host.hostClient.rpc["sessions.list"]({});
      if (!listed.ok || !fence.current()) return;
      const own = listed.data.sessions.find((session) => session.current);
      if (own === undefined) return;
      if (own.deviceId === enrollment.runnerId) {
        this.#bound.set(host.deploymentId, own.id);
        return;
      }
      // A session already bound elsewhere is refused by the Host; never ask.
      if (own.deviceId) {
        linkedElsewhere = true;
        return;
      }
      const signed = await this.#bridge.signSessionBinding({
        deploymentId: host.deploymentId,
        sessionId: own.id,
      });
      if (!fence.current() || signed.runnerId !== enrollment.runnerId) return;
      await host.hostClient.bindDeviceSession({
        machineId: enrollment.runnerId,
        proof: { issuedAt: signed.issuedAt, signature: signed.signature },
      });
      if (fence.current()) this.#bound.set(host.deploymentId, own.id);
    })()
      .catch(() => undefined)
      .finally(() => {
        // An answer that cannot change for this session stands until the session does.
        if (this.#binding !== at || linkedElsewhere) return;
        this.#binding = null;
        if (
          !this.#disposed &&
          fence.current() &&
          !this.#bound.has(host.deploymentId) &&
          this.#bindingAttempts < 3
        ) {
          this.#bindingRetry = setTimeout(() => {
            this.#bindingRetry = null;
            this.#maybeBind();
          }, 1_000);
        }
      });
  }

  /** Never throws, and never undoes the stop. The signed leave needs no session. */
  async #tellHost(stopped: IphoneAppsStopped): Promise<IphoneLeaveOutcome> {
    const { deploymentId, deploymentName, name, runnerId } = stopped;
    // Nothing reached the Home, or a retry already delivered it as a sign-out's detach can.
    if (runnerId === null || this.#delivered.has(runnerId)) return "removed";
    const pending = this.#pendingLeaves().find((leave) => leave.runnerId === runnerId);
    if (pending !== undefined && (await this.#deliver(pending)) === "removed") return "removed";
    this.#untold.set(runnerId, { deploymentId, deploymentName, name });
    this.#publish();
    return "unconfirmed";
  }

  /** Once per attachment of the iPhone's Deployment: move it if that Deployment moved. */
  #maybeRetarget(): void {
    const enrollment = this.#bridge.getSnapshot().enrollment;
    const host = this.#host;
    if (
      this.#disposed ||
      enrollment === null ||
      host === null ||
      host.deploymentId !== enrollment.deploymentId ||
      this.#retargetChecked === this.#hostGeneration
    ) {
      return;
    }
    this.#retargetChecked = this.#hostGeneration;
    const generation = this.#generation;
    const hostGeneration = this.#hostGeneration;
    void (async () => {
      const result = await host.hostClient.rpc["agentPhone.target.get"]({});
      if (
        !result.ok ||
        generation !== this.#generation ||
        hostGeneration !== this.#hostGeneration
      ) {
        return;
      }
      const now = this.#bridge.getSnapshot();
      if (now.enrollment === null || result.data.deploymentId !== now.enrollment.deploymentId) {
        return;
      }
      if (result.data.hostUrl !== now.enrollment.hostUrl || now.issue === "host-unreachable") {
        await this.#bridge.retarget(result.data);
      }
    })().catch(() => undefined);
  }

  /** The Deployment whose Host has just removed this phone, or null. */
  #observe(snapshot: IphoneAppsSnapshot): string | null {
    // After a restore the Home waits for this phone to bind a session again: try afresh.
    const signInRequired = snapshot.issue === "sign-in-required";
    if (signInRequired && !this.#signInRequired && snapshot.enrollment !== null) {
      this.#bound.delete(snapshot.enrollment.deploymentId);
      this.#binding = null;
      this.#bindingAttempts = 0;
    }
    this.#signInRequired = signInRequired;
    const durableRemoval = snapshot.removedFrom;
    if (!durableRemoval || this.#removedFrom?.deploymentId === durableRemoval.deploymentId)
      return null;
    this.#removedFrom = durableRemoval;
    this.#bound.delete(durableRemoval.deploymentId);
    this.#generation += 1;
    return durableRemoval.deploymentId;
  }

  #waitFor<T>(
    read: (snapshot: IphoneAppsSnapshot) => T | undefined,
    timeoutMs: number,
    generation: number,
  ): Promise<T | "superseded" | "timeout"> {
    return new Promise((resolve) => {
      let done = false;
      let unsubscribe: () => void = () => undefined;
      const finish = (value: T | "superseded" | "timeout") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        this.#wakers.delete(check);
        resolve(value);
      };
      const check = () => {
        if (generation !== this.#generation) return finish("superseded");
        const value = read(this.#bridge.getSnapshot());
        if (value !== undefined) finish(value);
      };
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      unsubscribe = this.#bridge.subscribe(check);
      this.#wakers.add(check);
      check();
    });
  }

  #publish(): void {
    if (this.#disposed) return;
    this.#state = this.#derive(this.#bridge.getSnapshot());
    for (const listener of this.#listeners) listener();
  }

  #derive(snapshot: IphoneAppsSnapshot): IphoneAppsState {
    return {
      adding: this.#adding?.deploymentId ?? null,
      phoneSetups: this.#setupsLoaded ? this.#phoneSetups : null,
      notice: [...this.#untold.values()].find((notice) => notice !== null) ?? null,
      removedFrom: this.#removedFrom,
      snapshot,
    };
  }
}

export interface IphoneAppsTiming {
  /** How long a stored enrollment has to come online. */
  readonly enrollWaitMs: number;
  /** How long telling the Host that the iPhone stopped may take. */
  readonly revokeMs: number;
}

const defaultTiming: IphoneAppsTiming = {
  enrollWaitMs: 60_000,
  revokeMs: 10_000,
};

/** An iPhone is minted at most this many enrollments per add. */
const maxEnrollments = 3;

export interface IphoneAppsHost {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}

export interface IphoneAppsState {
  readonly phoneSetups: PhoneSetups | null;
  readonly adding: string | null;
  /** Something the person must hear about after the fact, wherever they are. */
  readonly notice: IphoneAppsNotice | null;
  /** The Host removed this iPhone; the Deployment's row says so until the next add. */
  readonly removedFrom: NonNullable<IphoneAppsSnapshot["removedFrom"]> | null;
  readonly snapshot: IphoneAppsSnapshot;
}

/** The iPhone stopped, but the Host it was added to has not heard yet; its leave waits here. */
export interface IphoneAppsNotice {
  readonly deploymentId: string;
  /** The Host's own name for it, for when this phone no longer lists it; not kept by a restart. */
  readonly deploymentName: string | null;
  readonly name: string;
}

export type IphoneAddFailure =
  | { readonly kind: "enrolled-elsewhere" }
  | { readonly kind: "failed" }
  | { readonly kind: "host-mismatch" }
  | { readonly kind: "host-unreachable" }
  | { readonly kind: "needs-update" }
  | { readonly kind: "profile-mismatch" }
  | { readonly kind: "remote-access-off" }
  | { readonly kind: "too-long" }
  | { readonly kind: "webview-outdated" }
  /** The Host refused; `reason` is its safe code, said by the presenter, `said` its own words. */
  | { readonly kind: "host-refused"; readonly reason: string; readonly said?: string };

export type IphoneAddOutcome =
  | { readonly kind: "added"; readonly runnerId: string }
  | { readonly failure: IphoneAddFailure; readonly kind: "failed" }
  | { readonly kind: "superseded" };

type Minted = Extract<
  Awaited<ReturnType<HostClient["dispatch"]>>,
  { readonly type: "runner.enrollment.createPhone" }
>;

const superseded = { kind: "superseded" } as const;
interface Fence {
  readonly current: () => boolean;
  readonly generation: number;
}

/** A step this app stopped itself, in words written for the person. */
class IphoneStop extends Error {
  readonly words: string;
  constructor(words: string) {
    super(words);
    this.words = words;
  }
}

function failed(kind: Exclude<IphoneAddFailure["kind"], "host-refused">): IphoneAddOutcome {
  return { failure: { kind }, kind: "failed" };
}

/** A lost answer is asked again once with the same key, so the Host mints once. */
async function mint(
  hostClient: HostClient,
  input: {
    readonly access?: DeviceInitialAccess;
    readonly preparedIdentity: { readonly runnerId: string; readonly publicKeyPem: string };
    readonly mintKey: string;
    readonly name: string;
  },
): Promise<Minted> {
  const command = {
    idempotencyKey: input.mintKey,
    name: input.name,
    profile: "iphone",
    type: "runner.enrollment.createPhone",
    ...(input.access === undefined ? {} : { access: input.access }),
    preparedIdentity: input.preparedIdentity,
  } as const;
  let result: Awaited<ReturnType<HostClient["dispatch"]>>;
  try {
    result = await hostClient.dispatch(command);
  } catch (error) {
    if (isHostRefusal(error)) throw error;
    result = await hostClient.dispatch(command);
  }
  if (result.type !== "runner.enrollment.createPhone") {
    throw new IphoneStop("Opensteer did not add this iPhone.");
  }
  return result;
}

function mintFailure(error: unknown): IphoneAddFailure {
  const nativeCode = bridgeErrorCode(error);
  if (
    nativeCode === "remote-access-off" ||
    nativeCode === "host-mismatch" ||
    nativeCode === "host-unreachable"
  ) {
    return { kind: nativeCode };
  }
  if (nativeCode === "enrollment-refused") return { kind: "failed" };
  const failure = classifyClientFailure(error);
  if (failure.reason === "personal-remote-access-off") {
    return { kind: "remote-access-off" };
  }
  if (isHostRefusal(error)) {
    return {
      kind: "host-refused",
      reason: failure.reason,
      ...(failure.said ? { said: failure.said } : {}),
    };
  }
  return { kind: clientEndpointUnavailable(failure) ? "host-unreachable" : "failed" };
}

function issueFailure(issue: IphoneAppsIssue): IphoneAddFailure {
  switch (issue) {
    case "host-mismatch":
    case "host-unreachable":
    case "needs-update":
    case "profile-mismatch":
    case "remote-access-off":
      return { kind: issue };
    case "failed":
    case "enrollment-expired":
    case "enrollment-refused":
    case "protocol-error":
    case "removed":
    case "sign-in-required":
      return { kind: "failed" };
  }
}

function bridgeErrorCode(error: unknown): string | null {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

async function withDeadline<T>(operation: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
