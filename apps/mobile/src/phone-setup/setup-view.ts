import type { IphoneAppId } from "../platform/iphone-apps.js";
import { addIphoneFailureText } from "../iphone-apps/model.js";
import type { PhoneSetupDraft, PhoneSetupOutcome, PhoneSetupState } from "./phone-setup.js";

export interface SetupSwitch {
  readonly key: "browser" | "notifications" | IphoneAppId;
  readonly title: string;
  readonly detail: string;
  readonly value: boolean;
  /** The OS said no after Continue: the switch reads off and offers Settings. */
  readonly denied: boolean;
  readonly disabled: boolean;
}

export interface SetupFormProps {
  readonly title: string;
  readonly name: string;
  readonly onName: (name: string) => void;
  readonly agent: readonly SetupSwitch[];
  /** Photos, alone under its own footer: it shares the whole library. */
  readonly photos: SetupSwitch | null;
  readonly notifications: SetupSwitch;
  readonly noun: string;
  readonly onToggle: (key: SetupSwitch["key"], value: boolean) => void;
  readonly busy: boolean;
  readonly failure: string | null;
  readonly continueLabel: string;
  readonly onContinue: () => void;
  /** Offered after failure or on resume, so unfinished setup never traps the person here. */
  readonly onNotNow: (() => void) | null;
  readonly onOpenSettings: () => void;
  readonly disclosure: string;
}

const appCopy: Readonly<Record<IphoneAppId, { readonly title: string; readonly detail: string }>> =
  {
    "apple-calendar": { title: "Calendar", detail: "Read and add events" },
    "apple-contacts": { title: "Contacts", detail: "Look people up" },
    "apple-reminders": { title: "Reminders", detail: "Read and add reminders" },
    "iphone-location": { title: "Location", detail: "Where you are, when asked" },
    "iphone-photos": { title: "Photos", detail: "Find photos by date and place" },
  };

export const photosFooter = "Shares your whole library";

/** Screen control is set up from a computer, never here, so the screen is named as its own choice. */
export function setupDisclosure(opensteer: string, companies: string, noun: string): string {
  return `What your agent reads here goes to ${opensteer} and may go to ${companies}. Nothing else on this ${noun} is shared: not other apps, files or messages. Its screen is shared only if you turn on screen control.`;
}
export const allowInSettings = "Allow in Settings";

export function setupSwitches(input: {
  readonly draft: PhoneSetupDraft;
  readonly state: PhoneSetupState;
  readonly busy: boolean;
  readonly devicesAvailable: boolean;
  /** What this phone allows, if it is already on: setup never turns anything back on there. */
  readonly held: { readonly apps: boolean; readonly browser: boolean } | null;
  readonly noun: string;
}): {
  readonly agent: readonly SetupSwitch[];
  readonly photos: SetupSwitch | null;
  readonly notifications: SetupSwitch;
} {
  const one = (
    key: SetupSwitch["key"],
    title: string,
    detail: string,
    chosen: boolean,
    outcome: PhoneSetupOutcome | undefined,
    locked = false,
  ): SetupSwitch => ({
    key,
    title,
    detail,
    denied: outcome === "denied",
    value: chosen && outcome !== "denied",
    disabled: input.busy || locked,
  });
  // While setup runs, only a switch it was asked to turn on says the phone keeps it off: the rest
  // are off as chosen, and a phone just added holds them off for no other reason.
  const unlessHeldOff = (row: SetupSwitch, chosen: boolean, on: boolean | undefined) =>
    on === false && (chosen || !input.busy)
      ? {
          ...row,
          detail: `Off on this ${input.noun}. Turn it on in Devices.`,
          denied: false,
          disabled: true,
          value: false,
        }
      : row;
  const apps = (Object.keys(input.draft.apps) as IphoneAppId[]).map((app) => {
    const chosen = input.draft.apps[app] === true;
    return unlessHeldOff(
      one(app, appCopy[app].title, appCopy[app].detail, chosen, input.state.apps[app]),
      chosen,
      input.held?.apps,
    );
  });
  // An older Host stores no switches, so its Browser stays as it always was.
  const browser = one(
    "browser",
    "Browser",
    input.devicesAvailable
      ? `Open and use tabs on this ${input.noun}`
      : "Update Opensteer on your Mac to choose",
    input.draft.browser || !input.devicesAvailable,
    input.state.browser,
    !input.devicesAvailable,
  );
  return {
    agent: [
      unlessHeldOff(browser, input.draft.browser, input.held?.browser),
      ...apps.filter(({ key }) => key !== "iphone-photos"),
    ],
    photos: apps.find(({ key }) => key === "iphone-photos") ?? null,
    notifications: one(
      "notifications",
      "Notifications",
      "Tell you when your agent asks something or finishes",
      input.draft.notifications,
      input.state.notifications,
    ),
  };
}

export function setupFailureText(
  state: PhoneSetupState,
  opensteer: string,
  noun: string,
): string | null {
  return state.phase.kind === "failed"
    ? addIphoneFailureText(state.phase.failure, opensteer, noun)
    : null;
}

export interface ReadyFormProps {
  readonly title: string;
  readonly body: string;
  readonly agent: readonly ReadyRow[];
  readonly here: readonly ReadyRow[];
  readonly noun: string;
  readonly onDone: () => void;
}

export interface ReadyRow {
  readonly key: string;
  readonly title: string;
  readonly value: string;
  readonly attention: boolean;
}

export function readyRows(
  state: PhoneSetupState,
  devicesAvailable: boolean,
): { readonly agent: readonly ReadyRow[]; readonly here: readonly ReadyRow[] } {
  const value = (outcome: PhoneSetupOutcome | undefined): string => {
    switch (outcome) {
      case "on":
        return "On";
      case "denied":
        return "Not allowed in Settings";
      case "waiting":
        return "Waiting to be confirmed";
      case "unavailable":
        return "Not available";
      case "off":
      case undefined:
        return "Off";
    }
  };
  const row = (key: string, title: string, outcome: PhoneSetupOutcome | undefined): ReadyRow => ({
    key,
    title,
    value: value(outcome),
    attention: outcome === "denied" || outcome === "waiting" || outcome === "unavailable",
  });
  return {
    agent: [
      row("browser", "Browser", devicesAvailable ? state.browser : "on"),
      ...(Object.keys(state.apps) as IphoneAppId[]).map((app) =>
        row(app, appCopy[app].title, state.apps[app]),
      ),
    ],
    here: [row("notifications", "Notifications", state.notifications)],
  };
}

export function readyTitle(name: string): string {
  return `${name} is ready`;
}

export function readyBody(input: {
  readonly name: string;
  readonly homeName: string | null;
  readonly sharesAnything: boolean;
}): string {
  if (!input.sharesAnything)
    return `${input.name} is signed in. Your agent can't use it until you turn something on.`;
  return `Tabs you open here run here. Your agent${
    input.homeName === null ? "" : ` on ${input.homeName}`
  } can reach what you shared.`;
}

export function readyFooter(noun: string): string {
  return `Change any of this in Devices › This ${noun}.`;
}
