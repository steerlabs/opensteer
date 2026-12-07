/**
 * Every word the Devices screens, the Device and main computer pages and the asleep moment show,
 * by stable id. Web and phone both read these, so they say the same thing. `{name}` marks a
 * value filled in by `deviceWords`.
 */
export const devicesCopy = {
  "devices.title": "Devices",
  "devices.lead": "Opensteer runs on {home}. Agents reach your other devices through it.",
  "devices.lead.cloud": "your Cloud Computer",
  "devices.intro": "Agents reach your other devices through your main computer.",
  "devices.section.main": "Main computer",
  "devices.section.computers": "Computers",
  "devices.section.phones": "Phones",
  "devices.section.alsoSignedIn": "Also signed in",
  "devices.alsoSignedIn.caption": "Signed in to Opensteer in a browser. Agents can’t use these.",
  "devices.phones.empty": "No phones yet. Add a phone to use Opensteer on the go.",
  "devices.tag.main": "Main",
  "devices.tag.thisDevice": "This device",
  "devices.add": "Add a device",
  "devices.main.thisMac": "This Mac · Running",
  "devices.main.mac": "Online",
  "devices.main.server": "Online",
  "devices.main.cloud": "Always on",
  "devices.main.backedUp": "Backed up {time}",
  "devices.status.online": "Online",
  "devices.status.asleep": "Asleep · seen {time}",
  "devices.status.asleepNow": "Asleep",
  "devices.status.offline": "Offline · seen {time}",
  "devices.status.offlineNow": "Offline",
  "devices.status.needsUpdate": "Update Opensteer on {device}",
  "devices.status.screenThrough": "iPhone Screen · through {device}",
  "devices.asleep.explain": "Its tabs and apps wait until it wakes. Agents can’t use it meanwhile.",
  "devices.temporary.badge": "Temporary",
  "devices.temporary.explain":
    "This computer is removed once it has been disconnected for 10 minutes. A restart or a short network drop keeps it.",
  "devices.temporary.option":
    "Temporary: remove this computer once it has been disconnected for 10 minutes",
  "devices.temporary.optionDetail":
    "For a cloud machine you will shut down. A restart or a short network drop keeps it. Tasks still running there fail when it is removed.",
  "devices.temporary.away": "Offline · removed if not back within 10 minutes",
  "devices.switch.browser": "Browser",
  "devices.switch.apps": "Screen & apps",
  "devices.switch.files": "Files",
  "devices.switch.commands": "Run commands",
  "devices.switch.agents": "Run tasks",
  "devices.switch.footer":
    "Connected agents also need you to choose this device’s profile or app for them.",
  "devices.reach.title": "Who can use it",
  "devices.reach.nobody": "Allow no other computers",
  "devices.reach.owner": "Allow my agents",
  "devices.reach.deployment": "Allow agents in this Opensteer",
  "devices.switch.browserDetail": "Open and use tabs",
  "devices.switch.appsDetail": "See and control apps",
  "devices.switch.filesDetail": "Read and change files",
  "devices.switch.commandsDetail": "Run commands in a shell",
  "devices.switch.agentsDetail": "Start and run tasks here",
  "home.remoteAccess": "Remote access",
  "home.thisMac": "Running on this Mac",
  "main.kept": "This is your main computer, so it can’t be removed.",
  "home.address": "Address",
  "home.version": "Version",
  "home.owner": "Signed in as owner",
  "asleep.gate":
    "{device} isn’t reachable. It may be asleep or offline. Agents can’t use it until it’s back.",
  "asleep.activity": "Couldn’t reach {device}: asleep",
  "asleep.someDevice": "a device",
} as const;

export type DevicesCopyId = keyof typeof devicesCopy;

export function deviceWords(
  id: DevicesCopyId,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return devicesCopy[id].replace(/\{(\w+)\}/gu, (whole, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : whole,
  );
}

/** Why the main computer can't be removed. */
export function homeKeptWords(_home: "this-mac" | "mac" | "server" | "cloud"): string {
  return deviceWords("main.kept");
}
