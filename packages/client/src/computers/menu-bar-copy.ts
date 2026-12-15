/**
 * Every word the Mac menu bar popover and its dialogs show, keyed by stable
 * copy ids. This is the source of truth for these strings. `{name}` marks a
 * value filled in by `menuBarWords`.
 */
export const menuBarCopy = {
  "menubar.title": "Opensteer",
  "menubar.home": "Main computer: {home}",
  "menubar.moreHomes": "+{count} more",
  "menubar.noHome": "This Mac isn’t added to Opensteer yet.",
  "menubar.status.connected": "Connected",
  "menubar.status.local": "This Mac is your main computer · Running",
  "menubar.status.localStarting": "This Mac is your main computer · Starting…",
  "menubar.status.localAttention": "This Mac is your main computer · Needs attention",
  "menubar.status.localStopped": "This Mac is your main computer · Stopped",
  "menubar.status.reconnecting": "Reconnecting…",
  "menubar.status.signedOut": "Sign in to {home} again",
  "menubar.status.paused": "Stopped on this Mac",
  "menubar.needsYou": "{count} waiting for your answer",
  "menubar.needsYouOne": "1 waiting for your answer",
  "menubar.needsYouPartial": "At least {count} waiting for your answer",
  "menubar.needsYouUnread": "Couldn’t check {home} for questions waiting",
  "menubar.rightNow": "Right now",
  "menubar.rightNow.agent": "An agent",
  "menubar.rightNow.task": "A task",
  "menubar.rightNow.profile": "A browser profile",
  "menubar.rightNow.tab": "A new browser tab",
  "menubar.rightNow.app": "An app",
  "menubar.rightNow.files": "Files and commands",
  "menubar.rightNow.running": "Working on this Mac",
  "menubar.rightNow.backgroundJob": "A background job on this Mac",
  "menubar.rightNow.voice": "A voice call on this Mac",
  "menubar.rightNow.shell": "Files and commands from {machine}",
  "menubar.rightNow.forTask": "{using} · {task}",
  "menubar.thisMac": "This Mac",
  "menubar.thisMac.unreadable": "Open Opensteer to change what agents can use on this Mac.",
  "devices.switch.browser": "Browser",
  "devices.switch.apps": "Screen & apps",
  "devices.switch.files": "Files",
  "devices.switch.commands": "Run commands",
  "devices.switch.agents": "Run tasks",
  "devices.switch.browserDetail": "Open and use tabs",
  "devices.switch.appsDetail": "See and control apps",
  "devices.switch.filesDetail": "Read and change files",
  "devices.switch.commandsDetail": "Run commands in a shell",
  "devices.switch.agentsDetail": "Start and run tasks here",
  "menubar.switch.on": "On",
  "menubar.switch.fixedHome": "Always on. Opensteer lives on this computer.",
  "menubar.switch.fixed": "Always on",
  "menubar.switch.needsMacos": "On · needs macOS permission",
  "menubar.switch.unavailable": "That switch can’t be changed from here right now.",
  "menubar.switch.conflict": "This changed on another device. The switches show what’s set now.",
  "menubar.stopAll": "Stop everything on this Mac",
  "menubar.stopAll.offline": "Works even while {home} is asleep.",
  "menubar.stopped": "Stopped everything on this Mac at {time}.",
  "menubar.stopped.waiting":
    "Agents on this Mac are stopped. Checking that your main computer stopped everything too…",
  "menubar.stopped.waitingOverdue":
    "Agents on this Mac are stopped. Couldn’t confirm yet that your main computer stopped everything. Still checking.",
  "menubar.stopped.detail":
    "Agents can’t use this Mac until you resume. Your own tabs keep working, and you can still watch this Mac from your phone.",
  "menubar.stopping": "Stopping agents on this Mac…",
  "menubar.stop.unconfirmed": "Couldn’t confirm everything stopped",
  "menubar.stopped.confirmed": "{home} shows this Mac as stopped too.",
  "menubar.resume": "Resume",
  "menubar.stop.unsaved":
    "Opensteer couldn’t save Stop. Agents could start again when Opensteer restarts.",
  "menubar.stop.unread":
    "Opensteer couldn’t read whether you stopped agents on this Mac, so they stay stopped. Press Resume to let them use this Mac again.",
  "menubar.resume.unsaved": "Opensteer couldn’t save Resume, so agents stay stopped. Try again.",
  "menubar.open": "Open Opensteer",
  "menubar.settings": "Settings…",
  "menubar.more": "More",
  "menubar.openAtLogin": "Open at login",
  "menubar.quit": "Quit",
  "menubar.quit.title": "Quit Opensteer?",
  "menubar.quit.body": "Agents can’t use this Mac until you open it again.",
  "menubar.quit.bodyHome":
    "This Mac is your main computer, so your phone and other devices can’t use Opensteer until then either.",
  "menubar.quit.bodyUnknown": "Opensteer can’t tell right now whether agents are using this Mac.",
  "common.cancel": "Cancel",
} as const;

export type MenuBarCopyId = keyof typeof menuBarCopy;

export function menuBarComputer(platform: string): string {
  return platform === "win32" ? "this PC" : platform === "darwin" ? "this Mac" : "this computer";
}

/** Use only for built-in copy, before interpolating a Home name or thread title. */
export function menuBarPlatformText(text: string, platform: string): string {
  if (platform === "darwin") return text;
  return text.replace(
    /([Tt])his Mac\b/gu,
    (_, initial: string) => initial + menuBarComputer(platform).slice(1),
  );
}

/** One string, its `{placeholders}` filled from `values`. */
export function menuBarWords(
  id: MenuBarCopyId,
  values: Readonly<Record<string, string | number>> = {},
  platform = "darwin",
): string {
  const template = menuBarPlatformText(menuBarCopy[id], platform);
  return template.replace(/\{(\w+)\}/gu, (match, key: string) =>
    key in values ? String(values[key]) : match,
  );
}
