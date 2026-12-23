/**
 * Every word the Devices screens, the Device and main computer pages and the asleep moment show,
 * by stable id. Web and phone both read these, so they say the same thing. `{name}` marks a
 * value filled in by `deviceWords`.
 */
export const devicesCopy = {
  "devices.title": "Devices",
  "devices.lead": "Opensteer runs on {home}. Agents reach your other devices through it.",
  "devices.lead.cloud": "your Cloud Computer",
  "devices.intro": "Agents reach your other devices through the computer they run on.",
  "devices.section.main": "Your agents run on",
  "devices.section.computers": "Computers",
  "devices.section.phones": "Phones",
  "devices.section.alsoSignedIn": "Also signed in",
  "devices.alsoSignedIn.caption": "Signed in to Opensteer in a browser. Agents can’t use these.",
  "devices.phones.empty": "No phones yet. Add a phone to use Opensteer on the go.",
  "devices.tag.main": "Runs your agents",
  "devices.tag.thisDevice": "This device",
  "devices.add": "Add a device",
  "add.mac": "Mac",
  "add.mac.detail": "Install Opensteer on another Mac. Agents can use it too.",
  "add.mac.install": "Install Opensteer on the Mac.",
  "add.mac.signIn": "Sign in with the same Opensteer account.",
  "add.mac.add": "Choose Add this computer there. You decide whether agents can use it.",
  "add.mac.get": "Get Opensteer for Mac",
  "add.mac.send": "Send me the Mac download",
  "add.phone": "Phone",
  "add.phone.detail": "Use Opensteer on it. Agents can also use its apps and screen.",
  "add.phone.title": "Add a phone",
  "add.phone.steps":
    "Get the Opensteer app on the phone and sign in with the same Opensteer account.",
  "add.phone.scan": "Scan this with your phone’s camera to get Opensteer and sign in.",
  "add.phone.address": "Or open this address on your phone:",
  "add.phone.waiting": "Waiting for your phone to sign in…",
  "add.phone.cable": "Set up screen control by cable",
  "add.phone.cableDetail":
    "Plug an iPhone or Android phone into this computer. Works with a phone that has the Opensteer app or one without it.",
  // The phone app's Add a device still lists these two on their own; they point to a computer.
  "add.phone.iphoneScreen": "Let agents control an iPhone’s screen",
  "add.phone.iphoneScreenDetail":
    "An iPhone your agent controls through your Mac, plugged in or on the same Wi‑Fi.",
  "add.phone.agentPhone": "Let agents control an Android phone’s screen",
  "add.phone.agentPhoneDetail": "An Android phone plugged into a computer, set up over USB.",
  "add.phone.onMac":
    "Set these up in Opensteer on a computer: Devices › Add a device › Phone › Set up screen control by cable.",
  "devices.main.thisComputer": "This computer · Awake",
  "devices.main.mac": "Awake",
  "devices.main.server": "On",
  "devices.main.cloud": "On",
  "devices.status.online": "Online",
  "devices.status.asleep": "Asleep · seen {time}",
  "devices.status.asleepNow": "Asleep",
  "devices.status.offline": "Offline · seen {time}",
  "devices.status.offlineNow": "Offline",
  "devices.status.needsUpdate": "Update Opensteer on {device}",
  "devices.status.awake": "Awake",
  "devices.status.on": "On",
  "devices.status.notResponding": "Not responding",
  "join.main": "Your agents run here",
  "join.computer": "Computer",
  "join.phone": "Phone",
  "join.iphone": "iPhone",
  "join.thisComputer": "This computer",
  "devices.status.signInAgain": "Needs to sign in again",
  "devices.status.screenThrough": "iPhone Screen · through {device}",
  "devices.asleep.explain": "Its tabs and apps wait until it wakes. Agents can’t use it meanwhile.",
  "devices.asleep.wakes": "A task or an agent’s SSH connection wakes it.",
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
  "home.account": "Opensteer account",
  "home.thisComputer": "Running on this computer",
  "where.here": "Running on this computer",
  "where.there": "Running on {name}",
  "where.cloud": "Running on your Cloud Computer",
  "main.kept": "Your agents run on this computer, so it can’t be removed.",
  "home.address": "Address",
  "home.version": "Version",
  "home.owner": "Signed in as owner",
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
