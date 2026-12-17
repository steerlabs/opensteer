export interface RemovedViewProps {
  readonly title: string;
  readonly body: string;
  readonly onSetUpAgain: () => void;
  readonly onOk: () => void;
}

/**
 * Both orders — the session ending first, or the runner's 4010 — land here. `name` is the phone's
 * name in that Opensteer, where this phone kept it.
 */
export function removedCopy(input: {
  readonly name: string | null | undefined;
  readonly noun: string;
  readonly deploymentName: string;
}): Pick<RemovedViewProps, "body" | "title"> {
  return {
    title: `${input.name || `This ${input.noun}`} was removed from ${input.deploymentName}`,
    body: `The Opensteer app is signed out. Nothing on this ${input.noun} is shared.`,
  };
}
