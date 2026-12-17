import {
  OpensteerError,
  type AuthSessionId,
  type DeviceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import type { OpensteerStore, RunnerEnrollmentScreenSetup } from "@opensteer/database";
import { requirePersonalOwner } from "@opensteer/database";
import type {
  IphoneScreenAttachCommand,
  IphoneScreenDetachCommand,
  PhoneScreenAttachCommand,
  PhoneScreenDetachCommand,
  PhoneScreenEnrollment,
  PhoneScreenProof,
} from "@opensteer/protocol";
import { presenceRequired, type PresenceWidensCheck } from "../commands/presence.js";
import { verifyPhoneScreenProof } from "./phone-screen-proof.js";

export interface DeviceDriverManagementPort {
  screenDriver(
    runnerId: RunnerId,
  ): { readonly connectionGeneration: number; readonly screenDrivers: 1 } | null;
  change<T>(
    input: { readonly deviceIds: readonly DeviceId[]; readonly runnerIds: readonly RunnerId[] },
    commit: () => Promise<T>,
  ): Promise<T>;
}
export type DeviceDriverCommand =
  | IphoneScreenAttachCommand
  | IphoneScreenDetachCommand
  | PhoneScreenAttachCommand
  | PhoneScreenDetachCommand;
type Actor = { readonly userId: UserId; readonly sessionId: AuthSessionId | null };
interface DeviceDriverResults {
  "iphone.screen.attach": Awaited<ReturnType<OpensteerStore["attachIphoneScreen"]>>;
  "iphone.screen.detach": Awaited<ReturnType<OpensteerStore["detachIphoneScreen"]>>;
  "phone.screen.attach": Awaited<ReturnType<OpensteerStore["attachPhoneScreen"]>>;
  "phone.screen.detach": Awaited<ReturnType<OpensteerStore["detachPhoneScreen"]>>;
}
export type DeviceDriverResult<
  T extends DeviceDriverCommand["type"] = DeviceDriverCommand["type"],
> = T extends keyof DeviceDriverResults ? { readonly type: T } & DeviceDriverResults[T] : never;

export class DeviceDriverService {
  readonly store: OpensteerStore;
  readonly port: DeviceDriverManagementPort;
  constructor(store: OpensteerStore, port: DeviceDriverManagementPort) {
    this.store = store;
    this.port = port;
  }

  /**
   * `widens` is the door's presence check, asked in the transaction that turns a phone's screen
   * on or raises it; without one such a change is refused.
   */
  async execute<C extends DeviceDriverCommand>(
    actor: Actor,
    command: C,
    widens?: PresenceWidensCheck,
  ): Promise<DeviceDriverResult<C["type"]>> {
    await requirePersonalOwner(this.store.database, actor.userId);
    const presence = widens ?? (() => Promise.reject(presenceRequired()));
    const change = async (): Promise<DeviceDriverResult> => {
      const driver: DeviceDriverCommand = command;
      switch (driver.type) {
        case "iphone.screen.attach":
          return { type: driver.type, ...(await this.#attach(actor, driver, presence)) };
        case "iphone.screen.detach":
          return {
            type: driver.type,
            ...(await this.store.detachIphoneScreen({
              ...actor,
              idempotencyKey: driver.idempotencyKey,
              deviceId: driver.deviceId,
              expectedGeneration: driver.expectedGeneration,
              ...(driver.driverRunnerId ? { driverRunnerId: driver.driverRunnerId } : {}),
            })),
          };
        case "phone.screen.attach":
          return { type: driver.type, ...(await this.#attachPhone(actor, driver, presence)) };
        case "phone.screen.detach":
          return {
            type: driver.type,
            ...(await this.store.detachPhoneScreen({
              ...actor,
              idempotencyKey: driver.idempotencyKey,
              deviceId: driver.deviceId,
            })),
          };
      }
    };
    // Each command's own result: the switch above answers the command it was given.
    return this.port.change(await this.#changes(actor, command), change) as Promise<
      DeviceDriverResult<C["type"]>
    >;
  }

  /** An attach may join the phone's own row and fold another row of it: it changes any of them. */
  async #changes(actor: Actor, command: DeviceDriverCommand) {
    switch (command.type) {
      case "iphone.screen.detach":
      case "phone.screen.detach":
        return { deviceIds: [command.deviceId], runnerIds: [] };
      case "iphone.screen.attach":
      case "phone.screen.attach": {
        const ios = command.type === "iphone.screen.attach";
        return {
          deviceIds: [
            ...new Set([
              ...(command.target.kind === "new" ? [] : [command.target.deviceId]),
              ...(await this.store.phoneDeviceIds(actor.userId, ios ? "ios" : "android")),
            ]),
          ].sort(),
          runnerIds: [ios ? command.driverRunnerId : command.runnerId],
        };
      }
    }
  }

  #attach(actor: Actor, command: IphoneScreenAttachCommand, widens: PresenceWidensCheck) {
    const driver = this.port.screenDriver(command.driverRunnerId);
    if (!driver)
      throw new OpensteerError({
        code: "conflict",
        message:
          "Open Opensteer on the Mac connected to this iPhone and update it to support screen drivers.",
      });
    return this.store.attachIphoneScreen({
      ...actor,
      idempotencyKey: command.idempotencyKey,
      driverRunnerId: command.driverRunnerId,
      driverConnectionGeneration: driver.connectionGeneration,
      negotiatedScreenDrivers: driver.screenDrivers,
      ...(command.identityHash ? { identityHash: command.identityHash } : {}),
      ...(command.screen ? { screen: command.screen, widens } : {}),
      target: command.target,
    });
  }

  async #attachPhone(actor: Actor, command: PhoneScreenAttachCommand, widens: PresenceWidensCheck) {
    return this.store.attachPhoneScreen({
      ...actor,
      idempotencyKey: command.idempotencyKey,
      runnerId: command.runnerId,
      target: command.target,
      access: command.access,
      ...(command.identityHash ? { identityHash: command.identityHash } : {}),
      ...(command.proof ? { proof: command.proof } : {}),
      ...(await this.#proved(actor.userId, command.proof)),
      widens,
    });
  }

  /**
   * The phone a screen enrollment is for, which the helper redeeming it becomes the screen of. A
   * retry of the mint answers with the phone it first resolved, never resolving again: its proof
   * may be stale by now, and its helper may have made the phone since.
   */
  async screenEnrollment(
    ownerId: UserId,
    idempotencyKey: string,
    screen: PhoneScreenEnrollment,
  ): Promise<RunnerEnrollmentScreenSetup> {
    const minted = await this.store.mintedRunnerEnrollmentScreenSetup({
      createdBy: ownerId,
      idempotencyKey,
    });
    return (
      minted ?? {
        access: screen.access,
        deviceId: await this.store.resolveAndroidScreenPhone({
          ownerId,
          target: screen.target,
          ...(screen.identityHash ? { identityHash: screen.identityHash } : {}),
          ...(await this.#proved(ownerId, screen.proof)),
        }),
        identityHash: screen.identityHash ?? null,
      }
    );
  }

  /** The phone a screen proof names, checked against this Deployment; none for no proof. */
  async #proved(
    ownerId: UserId,
    proof: PhoneScreenProof | undefined,
  ): Promise<{ readonly proofDeviceId?: DeviceId }> {
    if (!proof) return {};
    const deployment = await this.store.getDeployment();
    if (!deployment)
      throw new OpensteerError({ code: "internal", message: "This Home has no Deployment." });
    const proofDeviceId = await verifyPhoneScreenProof(this.store, {
      deploymentId: deployment.id,
      now: Date.now(),
      ownerId,
      proof,
    });
    return proofDeviceId ? { proofDeviceId } : {};
  }
}
