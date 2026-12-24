import {
  machineAccessShareIssues,
  machineAccessShareComponents,
  machineAccessMaxShares,
  type MachineAccessShare,
  type AccessChange,
  type AccessDeviceView,
} from "@opensteer/protocol";
import { accessCopy as words, accessList } from "./copy.js";
import { openDevice } from "./destinations.js";

export function shortFolderPath(path: string, home?: string | null) {
  if (!home) return path;
  if (path === home) return "~";
  return path.startsWith(home + "/") || (home.includes("\\") && path.startsWith(home + "\\"))
    ? "~" + path.slice(home.length)
    : path;
}

export function checkAccessFolder(
  folders: readonly MachineAccessShare[],
  raw: string,
  home?: string | null,
) {
  const entered = raw.trim();
  const expanded =
    home &&
    (entered === "~" ||
      entered.startsWith("~/") ||
      (home.includes("\\") && entered.startsWith("~\\")))
      ? home + entered.slice(1)
      : entered;
  const path = expanded.startsWith("/")
    ? expanded.replace(/\/+$/u, "")
    : expanded.replace(/[\\/]+$/u, "");
  const folder: MachineAccessShare = { path, mode: "read" };
  const parts = machineAccessShareComponents(path);
  if (!parts || machineAccessShareIssues([folder]).length)
    return { problem: home ? words.fullPath : words.absolutePath, folder: null };
  const name = shortFolderPath(path, home);
  for (const other of folders) {
    if (!machineAccessShareIssues([other, folder]).length) continue;
    const picked = shortFolderPath(other.path, home);
    const depth = machineAccessShareComponents(other.path)?.length;
    const problem =
      depth === parts.length
        ? words.alreadyPicked(picked)
        : depth && depth < parts.length
          ? words.inside(name, picked)
          : words.contains(name, picked);
    return { problem, folder: null };
  }
  if (folders.length >= machineAccessMaxShares)
    return { problem: words.folderLimit(machineAccessMaxShares), folder: null };
  return { problem: null, folder };
}

/** `mainName` names the computer the agents run on, where tasks run when they don't run here. */
export function filesView(
  device: AccessDeviceView,
  mainName: string | undefined,
  home?: string | null,
) {
  const main = mainName ?? words.main;
  const { deviceId, files } = device;
  if (!files) return null;
  const off = device.access === "none";
  const rule = files.alwaysOn ? "allow" : off ? "refuse" : files.rule;
  const choices =
    off || files.alwaysOn
      ? []
      : (["allow", "ask", "selected", "refuse"] as const).map((value) => ({
          value,
          label: words.files[value][0],
          note: words.files[value][1],
          change: {
            kind: "files",
            deviceId,
            rule: value === device.access ? null : value,
          } satisfies AccessChange,
        }));
  const update = (folders: MachineAccessShare[]): AccessChange => ({
    kind: "files",
    deviceId,
    rule: "selected",
    folders,
  });
  const rows =
    rule !== "selected"
      ? []
      : files.folders.map((folder, index) => ({
          ...folder,
          title: folder.path.split(/[\\/]/u).at(-1),
          detail: shortFolderPath(folder.path, home),
          summary: words.folderMode[folder.mode],
          change: (mode: MachineAccessShare["mode"] | null) =>
            update(
              files.folders.flatMap((item, i) =>
                i !== index ? [item] : mode ? [{ ...item, mode }] : [],
              ),
            ),
        }));
  return {
    title: words.filesTitle,
    rule,
    choices,
    rows,
    disabled: off || files.alwaysOn,
    summary: files.alwaysOn
      ? words.alwaysOn
      : off
        ? words.preset.none
        : words.filesSummary(rule, rows.length),
    detail: files.alwaysOn ? words.tasksNeedFiles : accessList(rows.map((f) => f.detail)) || null,
    note: off
      ? words.disabled(device.name)
      : files.alwaysOn
        ? words.tasksNeedFiles
        : rule === "selected"
          ? words.folderNote(main)
          : rule === "allow" && files.runTasks
            ? null
            : words.runElsewhere(main),
    link: off ? openDevice(device) : null,
    add:
      rule === "selected"
        ? {
            title: words.addFolder,
            detail: rows.length ? null : words.noFolders,
            check: (raw: string) => {
              const { folder, problem } = checkAccessFolder(files.folders, raw, home);
              return { problem, change: folder ? update([...files.folders, folder]) : null };
            },
          }
        : null,
    runTasks:
      rule === "allow" && !files.alwaysOn
        ? {
            title: words.runTasks,
            on: files.runTasks,
            change: (on: boolean): AccessChange => ({
              kind: "files",
              deviceId,
              rule: files.own,
              runTasks: on,
            }),
          }
        : null,
  };
}
