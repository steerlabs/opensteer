import type { PersonalHomeShelf, ShelvedHome } from "./personal-home-shelf.js";

export interface FormerMainHandoffPorts {
  readonly shelf: Pick<
    PersonalHomeShelf,
    "current" | "handoffDone" | "movedRunnerDirectory" | "pendingHandoff" | "setAsideMoved"
  >;
  /** Stops this Mac's Home made as `home` and sets it aside (`retireMoved`); repeatable. */
  retire(home: ShelvedHome): Promise<void>;
  /** This Mac carries on as a device of that Opensteer, from the identity set aside. */
  continueAsDevice(input: {
    readonly deploymentId: string;
    readonly identityDirectory: string;
  }): Promise<void>;
}

/**
 * Opensteer moved away from this Mac: carries the handoff the shelf wrote down
 * (`setAsideMoved`) through to its end. The Home is set aside, then this Mac carries on as an
 * ordinary device of that Opensteer with the same identity, and only then is the handoff
 * forgotten. Called right after the Home is retired and again at every launch, so a quit at any
 * point in between still ends with this Mac the same device, never added again. Nothing else
 * (a read of the account's list, say) stands between the two.
 */
export async function finishFormerMainHandoff(ports: FormerMainHandoffPorts): Promise<void> {
  const home = await ports.shelf.pendingHandoff();
  if (!home) return;
  const current = await ports.shelf.current();
  // The same Opensteer was moved back here since: this Mac keeps it, and is no device of it.
  if (current?.deploymentId === home.deploymentId && current.hostInstanceId !== home.hostInstanceId)
    return ports.shelf.handoffDone(home);
  // Still this Mac's record: stopped the way quitting stops it, then set aside. Otherwise only
  // the renames are left to finish, and whatever Home this Mac keeps now is left as it is.
  if (current?.hostInstanceId === home.hostInstanceId) await ports.retire(home);
  else await ports.shelf.setAsideMoved(home);
  await ports.continueAsDevice({
    deploymentId: home.deploymentId,
    identityDirectory: ports.shelf.movedRunnerDirectory(home),
  });
  await ports.shelf.handoffDone(home);
}
