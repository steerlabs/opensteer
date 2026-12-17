import { isAgentGrantCoveringResource, type AgentGrant, type UserId } from "@opensteer/core";
import {
  deviceSwitchAdmits,
  type GrantedDeviceApproval,
  type IntegrationRequesterLent,
} from "@opensteer/database";
import { callerLineage, type AgentCaller } from "./agent-caller.js";

/**
 * What a connection's lineage (the connection, or a Run or automation under its grant) is lent
 * now of the person's device approvals: the one rule's answer (`grantedDeviceApprovals`), with the
 * grant it was read for. Everything that shows or names a device, an app, an approval or a tool to
 * a connection takes it from here, never from the grant's own resources.
 */
export interface LentNow extends IntegrationRequesterLent {
  readonly approvalIds: ReadonlySet<string>;
  readonly deviceIds: ReadonlySet<string>;
}

/** Reads the one rule for an owner and a grant. */
export type LendingReader = (
  ownerUserId: UserId,
  grant: AgentGrant,
) => Promise<readonly GrantedDeviceApproval[]>;

const read = new WeakMap<AgentCaller, Promise<LentNow | null>>();

/**
 * The rule read once per call: every handler and lookup the call reaches with the same caller
 * shares it. Null, with no query, for the person's own work and their own agents.
 */
export function lentNow(caller: AgentCaller, reader: LendingReader): Promise<LentNow | null> {
  const lineage = callerLineage(caller);
  if (!lineage) return Promise.resolve(null);
  let lent = read.get(caller);
  if (!lent) {
    lent = reader(caller.userId, lineage.grant).then((approvals) => ({
      grant: lineage.grant,
      approvals,
      approvalIds: new Set(approvals.map(({ id }) => id.toLowerCase())),
      deviceIds: lentDeviceIds({ grant: lineage.grant, approvals }),
    }));
    // A failed read is not kept: the next asks again.
    lent.catch(() => read.delete(caller));
    read.set(caller, lent);
  }
  return lent;
}

/**
 * The devices a lineage is lent: those of the approvals the one rule lends it, and those a covering
 * resource names (the grant, as the Home holds it, keeps one only while it is one of the person's
 * devices, `grantAsHeld`).
 */
export function lentDeviceIds(lent: IntegrationRequesterLent): ReadonlySet<string> {
  return new Set([
    ...lent.approvals.map(({ deviceId }) => deviceId),
    ...(lent.grant.scope === "selected" ? (lent.grant.files ?? []) : []),
    ...(lent.grant.scope === "selected"
      ? lent.grant.resources.flatMap((resource) =>
          isAgentGrantCoveringResource(resource) ? [resource.deviceId] : [],
        )
      : []),
  ]);
}

/**
 * A phone's screen as a selected grant reads it: the Macs that drive it (the current driver, every
 * screen driver, and the Mac its setup is on) are named only when that Mac is a device the grant is
 * lent itself (`lentRunner`, the check its device rows are filtered by). What runs on the phone (its
 * own app, an Android phone's screen helper) is the phone, and stays. Of a hidden Mac's setup only
 * that it is on a Mac is said. `opensteer_state`'s devices and `computer_list` both project through
 * this.
 */
export function lentPhoneDisplay<
  Display extends {
    readonly driver: { readonly role: string; readonly runnerId: string } | null;
    readonly drivers?: readonly { readonly runnerId: string }[] | undefined;
    readonly setup: { readonly location: string; readonly driverRunnerId?: string };
  },
>(display: Display, lentRunner: (runnerId: string) => boolean): Display {
  const { driver, drivers, setup } = display;
  const onPhone = driver?.role === "self" || setup.location === "android-usb";
  return {
    ...display,
    driver: driver && (onPhone || lentRunner(driver.runnerId)) ? driver : null,
    ...(drivers ? { drivers: drivers.filter(({ runnerId }) => lentRunner(runnerId)) } : {}),
    setup:
      setup.driverRunnerId === undefined || lentRunner(setup.driverRunnerId)
        ? setup
        : { location: setup.location },
  } as Display;
}

/**
 * What is lent is read once per listing, and never outlives a wait: after the person answered a
 * held Request, and before each call a program makes, the next read asks the rule again. A call
 * that does not wait reads it once, as before.
 */
export function forgetLent(caller: AgentCaller): void {
  read.delete(caller);
}

/**
 * The person's devices this lineage may learn of: a selected grant, the devices of what it is lent
 * now and those its covering resources name; a grant of everything, every device of the person (a device is not an approval); the
 * person's own work and their own agents, every device.
 */
export function lentDevice(lent: LentNow | null): (deviceId: string) => boolean {
  if (!lent || lent.grant.scope !== "selected") return () => true;
  return (deviceId) => lent.deviceIds.has(deviceId);
}

/** The requester fields that hand a store read what the caller was lent, so it reads no more. */
export function lentRequester(lent: LentNow | null): { readonly lent?: IntegrationRequesterLent } {
  return lent ? { lent: { grant: lent.grant, approvals: lent.approvals } } : {};
}

/**
 * A device as a selected grant reads it: what the approvals it holds there need, and nothing of
 * the apps, data stores, permissions or capabilities it does not hold (rule 5). Its name, whether
 * it is online, its Apps switch, and the state of each app it holds; for a Mac app, whether
 * computer use is ready there; for a phone screen, the screen's own state; for a device it holds
 * whole, its live facts and whether a task can start there. A device whose "Let agents use" is
 * off, read as every tool's admission reads it (`deviceSwitchAdmits`), is named and said to be off
 * (`access.policy.use` false), with nothing it reports now.
 */
export function lentMachineView(
  machine: { readonly id: string } & Record<string, unknown>,
  held: readonly Pick<GrantedDeviceApproval, "definitionId" | "target">[],
  options: {
    readonly holdsDevice?: boolean;
    readonly canRunTasks?: boolean;
    /** Whether a Mac (by its Runner) is a device the grant is lent: see `lentPhoneDisplay`. */
    readonly lentRunner: (runnerId: string) => boolean;
  },
): Record<string, unknown> {
  const definitions = new Set(held.flatMap(({ definitionId }) => definitionId ?? []));
  const app = (kind: "mac-app" | "phone-screen") =>
    held.some(({ target }) => target.kind === "computer-app" && target.app.kind === kind);
  const access = machine.access as { readonly policy?: { readonly apps?: unknown } } | undefined;
  if (!deviceSwitchAdmits(access?.policy, "use"))
    return {
      id: machine.id,
      name: machine.name,
      kind: machine.kind,
      status: machine.status,
      access: { policy: { use: false, apps: access?.policy?.apps ?? null } },
    };
  const computerUse = machine.computerUse as
    { readonly state?: unknown; readonly detail?: unknown } | undefined;
  const apps = Array.isArray(machine.apps)
    ? (machine.apps as readonly { readonly definitionId?: unknown }[]).filter(
        ({ definitionId }) => typeof definitionId === "string" && definitions.has(definitionId),
      )
    : [];
  return {
    id: machine.id,
    name: machine.name,
    kind: machine.kind,
    status: machine.status,
    access: { policy: { apps: access?.policy?.apps ?? null } },
    apps,
    ...(options.holdsDevice && machine.live !== undefined ? { live: machine.live } : {}),
    // Whether `computerId` may name it for a new task: said only of a device held whole.
    ...(options.holdsDevice ? { canRunTasks: options.canRunTasks === true } : {}),
    ...(app("mac-app") && computerUse
      ? { computerUse: { state: computerUse.state ?? null, detail: computerUse.detail ?? null } }
      : {}),
    ...(app("phone-screen")
      ? {
          phoneDisplay: machine.phoneDisplay
            ? lentPhoneDisplay(
                machine.phoneDisplay as Parameters<typeof lentPhoneDisplay>[0],
                options.lentRunner,
              )
            : null,
        }
      : {}),
  };
}
