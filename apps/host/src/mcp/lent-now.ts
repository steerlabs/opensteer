import { isAgentGrantCoveringResource, type AgentGrant, type UserId } from "@opensteer/core";
import {
  decideDeviceThing,
  deviceSwitchAdmits,
  type DeviceThingSubject,
} from "@opensteer/database";
import { actTool } from "../devices/computer-access.js";
import { callerLineage, type AgentCaller } from "./agent-caller.js";

/**
 * What a connection's lineage (the connection, or a Run or automation under its grant) is shown
 * now of the person's devices: what the one rule lends it or asks about (`shownDeviceThings`), with
 * the grant it was read for. Everything that shows or names a device, an app or a screen to a connection takes it
 * from here, never from the grant's own resources.
 */
export interface LentNow {
  readonly grant: AgentGrant;
  readonly things: readonly DeviceThingSubject[];
  readonly deviceIds: ReadonlySet<string>;
}

/** Reads the one rule for an owner and a grant. */
export type LendingReader = (
  ownerUserId: UserId,
  grant: AgentGrant,
) => Promise<readonly DeviceThingSubject[]>;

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
    lent = reader(caller.userId, lineage.grant).then((things) => ({
      grant: lineage.grant,
      things,
      deviceIds: lentDeviceIds(lineage.grant, things),
    }));
    // A failed read is not kept: the next asks again.
    lent.catch(() => read.delete(caller));
    read.set(caller, lent);
  }
  return lent;
}

/**
 * The devices a lineage is lent: those of the things the one rule lends it, and those a covering
 * resource names (the grant, as the Home holds it, keeps one only while it is one of the person's
 * devices, `grantAsHeld`).
 */
function lentDeviceIds(
  grant: AgentGrant,
  things: readonly DeviceThingSubject[],
): ReadonlySet<string> {
  return new Set([
    ...things.map(({ deviceId }) => deviceId),
    ...(grant.scope === "selected"
      ? [
          ...(grant.files ?? []),
          ...grant.resources.flatMap((resource) =>
            isAgentGrantCoveringResource(resource) ? [resource.deviceId] : [],
          ),
        ]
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
    readonly input?: { readonly state: string };
    readonly driver: { readonly role: string; readonly runnerId: string } | null;
    readonly drivers?: readonly { readonly runnerId: string }[] | undefined;
    readonly setup: { readonly location: string; readonly driverRunnerId?: string };
  },
>(
  display: Display,
  lentRunner: (runnerId: string) => boolean,
  screen: DeviceThingSubject,
  grant: AgentGrant,
): Display {
  const { driver, drivers, setup } = display;
  const onPhone = driver?.role === "self" || setup.location === "android-usb";
  return {
    ...display,
    ...(display.input?.state === "ready" &&
    decideDeviceThing(screen, grant, actTool).answer !== "allow"
      ? { input: { state: "unavailable", reason: { kind: "approval-required" } } }
      : {}),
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

/**
 * A device as a selected grant reads it: what the things it holds there need, and nothing of
 * the apps, data stores, permissions or capabilities it does not hold (rule 5). Its name, whether
 * it is online, its Apps switch, and the state of each app it holds; for a Mac app, whether
 * computer use is ready there; for a phone screen, the screen's own state; for a device it holds
 * whole, its live facts and whether a task can start there. A device whose "Let agents use" is
 * off, read as every tool's admission reads it (`deviceSwitchAdmits`), is named and said to be off
 * (`access.policy.use` false), with nothing it reports now.
 */
export function lentMachineView(
  machine: { readonly id: string } & Record<string, unknown>,
  held: readonly DeviceThingSubject[],
  options: {
    readonly grant: AgentGrant;
    readonly holdsDevice?: boolean;
    readonly canRunTasks?: boolean;
    /** Whether a Mac (by its Runner) is a device the grant is lent: see `lentPhoneDisplay`. */
    readonly lentRunner: (runnerId: string) => boolean;
  },
): Record<string, unknown> {
  const definitions = new Set(held.map(({ definitionId }) => definitionId));
  const holdsApp = held.some(({ app }) => app && "bundleId" in app);
  const screen = held.find(({ thing }) => thing === "screen");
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
    ...(holdsApp && computerUse
      ? { computerUse: { state: computerUse.state ?? null, detail: computerUse.detail ?? null } }
      : {}),
    ...(screen
      ? {
          phoneDisplay: machine.phoneDisplay
            ? lentPhoneDisplay(
                machine.phoneDisplay as Parameters<typeof lentPhoneDisplay>[0],
                options.lentRunner,
                screen,
                options.grant,
              )
            : null,
        }
      : {}),
  };
}
