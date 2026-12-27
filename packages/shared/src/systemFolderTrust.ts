import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { win32 } from "node:path";
import { z } from "zod";
import { processSupervisorExecutableVariable } from "./processControl.js";
import { windowsSystemRoot } from "./windowsSystem.js";

const repair = "Ask this computer's administrator to repair it.";
export const systemFolderProblem = {
  changeable: `Someone other than an administrator can change the System folder. ${repair}`,
  replaced: `Part of the System folder is a link or has the wrong type. ${repair}`,
  unreadable: `This user cannot read the System folder. ${repair}`,
  unchecked:
    "Opensteer could not find out just now who controls the System folder. If this stays, tell this computer's administrator.",
  text: `The System folder has a file that is not plain text. ${repair}`,
  large: `The System folder is too large. At most 1000 files and 16 MB fit. ${repair}`,
  changing: "The System folder is being changed right now.",
} as const;

/** The folder cannot be used. Nothing in it counts until it can. */
export class SystemFolderStop extends Error {
  /** Nobody who administers this computer made it. */
  readonly strangers: boolean;
  /** Nothing is known to be wrong with it, so it is worth another look in seconds. */
  readonly passing: boolean;
  constructor(problem: keyof typeof systemFolderProblem, strangers = false) {
    super(systemFolderProblem[problem]);
    this.strangers = strangers;
    this.passing = problem === "unchecked" || problem === "changing";
  }
}

export interface SystemFolderEntry {
  readonly path: string;
  readonly info: BigIntStats;
}
/** Where an administrator installs the System folder, and what proves that one did. */
export interface SystemFolderPlace {
  readonly directory: () => Promise<string>;
  /** Asked of the folder and the directory it is in. */
  readonly access: (
    parent: SystemFolderEntry,
    folder: SystemFolderEntry,
  ) => Promise<{
    /** Only an administrator can change either. */
    readonly controlled: boolean;
    /** Where any login could make the folder, one who is no administrator did. */
    readonly strangers: boolean;
  }>;
  /** Asked of every file and directory in it at the moment it is read. */
  readonly rule: (info: BigIntStats) => boolean;
  /**
   * Whether only an administrator can change any of these, everything in the folder: for a system
   * whose answer `rule` can't have, and which is asked for all of them at once.
   */
  readonly controlled?: (entries: readonly SystemFolderEntry[]) => Promise<boolean>;
  /** What the app tells the Host it starts, which then asks nobody again. */
  readonly environment?: () => Readonly<Record<string, string>>;
}

/** Root owns it and nobody else may write it. An access list here was set by root, too. */
export function rootOnly(info: Pick<BigIntStats, "uid" | "mode" | "isSymbolicLink">) {
  // Linux reports every link as writable. The reader refuses links by itself.
  return info.uid === 0n && (info.isSymbolicLink() || (info.mode & 0o022n) === 0n);
}

const posix: SystemFolderPlace = {
  directory: async () =>
    process.platform === "darwin"
      ? "/Library/Application Support/Opensteer/system"
      : "/etc/opensteer/system",
  access: async (parent, folder) => ({
    controlled: rootOnly(parent.info) && rootOnly(folder.info),
    strangers: false,
  }),
  rule: rootOnly,
};

const trustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const administrators = new Set([
  "SY",
  "S-1-5-18",
  "BA",
  "S-1-5-32-544",
  trustedInstaller,
  // Stands for whoever creates a file, which only the others can.
  "CO",
  "S-1-3-0",
]);
/** Read, execute, list, read attributes, read the access list, synchronize. */
const readRights = 0xa01200a9;
const readNames = new Set(["FR", "FX", "GR", "GX", "RC", "CC", "SW", "WP", "LO"]);

/**
 * Whether a Windows owner and access list, as SDDL text, let only administrators change a
 * directory and what inherits from it. A denied right is never counted in anyone's favor.
 */
export function administratorsOnly(sddl: string) {
  const [, list] = /^O:(?:S-[\d-]+|[A-Z]{2})(?:G:(?:S-[\d-]+|[A-Z]{2}))?D:(.*)$/su.exec(sddl) ?? [];
  if (!administrators.has(ownerOf(sddl)) || list === undefined) return false;
  const [, entries] = /^(?:P|AR|AI)*((?:\([^()]*\))*)(?:S:.*)?$/su.exec(list) ?? [];
  if (entries === undefined) return false;
  return (entries.match(/[^()]+/gu) ?? []).every((entry) => {
    const [type, , rights = "", , , who = ""] = entry.split(";");
    if (type === "D" || administrators.has(who)) return true;
    if (type !== "A") return false;
    return /^0x[\da-f]+$/iu.test(rights)
      ? (BigInt(rights) & ~BigInt(readRights)) === 0n
      : /^(?:[A-Z]{2})*$/u.test(rights) &&
          (rights.match(/../gu) ?? []).every((name) => readNames.has(name));
  });
}

const ownerOf = (sddl: string) => /^O:(S-[\d-]+|[A-Z]{2})(?=[GD]:|$)/u.exec(sddl)?.[1] ?? "";
/** The built-in administrator of a computer or a domain, and the groups of a domain's. */
const administratorsLogin = /^(?:LA|DA|EA|S-1-5-21-[\d-]+-(?:500|512|519))$/u;

/** Whether the owner of a Windows folder is a login that administers nothing. */
export function strangersOwn(sddl: string) {
  const owner = ownerOf(sddl);
  return owner !== "" && !administrators.has(owner) && !administratorsLogin.test(owner);
}

/** What `folder-access` of the process supervisor answers (`folder_access_windows.go`). */
const FolderAccessSchema = z.object({
  programData: z.string().refine(win32.isAbsolute),
  folders: z.array(z.object({ sddl: z.string().optional(), error: z.int().optional() })),
});
/** It answers in milliseconds, and a computer that is starting may take its time to start it. */
const askTimeoutMs = 5_000;
/** Windows starts a program with 32,767 characters at most. */
const mostAskedCharacters = 24_000;

/**
 * Asks Windows through a program of our own: it answers for a link itself and not for what that
 * leads to, no policy of a company's keeps it from it, and the environment has no say in it.
 */
const askWindows = (supervisor: string | undefined, paths: readonly string[]) =>
  new Promise<z.infer<typeof FolderAccessSchema>>((resolve, reject) => {
    if (!supervisor) return reject(new Error(`${processSupervisorExecutableVariable} is not set`));
    execFile(
      supervisor,
      ["folder-access", ...paths],
      { windowsHide: true, timeout: askTimeoutMs, env: {} },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          resolve(FolderAccessSchema.parse(JSON.parse(stdout)));
        } catch (invalid) {
          reject(invalid);
        }
      },
    );
  });
/** The same paths in parts that one start of the program takes. */
function startable(paths: readonly string[]): readonly string[][] {
  const parts: string[][] = [];
  let characters = Number.POSITIVE_INFINITY;
  for (const path of paths) {
    // Quoted, and apart from the next.
    characters += path.length + 3;
    if (characters > mostAskedCharacters) {
      parts.push([]);
      characters = path.length + 3;
    }
    parts.at(-1)!.push(path);
  }
  return parts;
}
const accessDenied = 5;
const notThere = new Set([2, 3]);
/** Where ProgramData is, from the app to the Host it starts; empty while nobody knows. */
const programDataVariable = "OPENSTEER_PROGRAM_DATA";

/** `app`: the process supervisor, as the app knows it. A Host has what its app told it instead. */
export function windowsPlace(app?: string): SystemFolderPlace {
  const supervisor = app ?? process.env[processSupervisorExecutableVariable];
  const told = app === undefined ? process.env[programDataVariable] : undefined;
  let said = told && win32.isAbsolute(told) ? told : undefined;
  let programData = said === undefined ? undefined : Promise.resolve(said);
  const ask = async (paths: readonly string[]) => {
    const answer = await askWindows(supervisor, paths).catch(() => {
      throw new SystemFolderStop("unchecked");
    });
    return paths.map((_, index) => {
      const { sddl, error = 0 } = answer.folders[index] ?? {};
      if (sddl !== undefined) return sddl;
      throw new SystemFolderStop(
        error === accessDenied ? "unreadable" : notThere.has(error) ? "changing" : "unchecked",
      );
    });
  };
  /** The owner and access list of each. A change of them moves the change time. */
  const remembered = () => {
    let known: { readonly stamp: string; readonly sddls: readonly string[] } | undefined;
    return async (entries: readonly SystemFolderEntry[]) => {
      const stamp = entries
        .map(({ path, info }) => [path, info.ino, info.ctimeNs].join("\0"))
        .join();
      if (known?.stamp === stamp) return known.sddls;
      const sddls: string[] = [];
      for (const paths of startable(entries.map(({ path }) => path)))
        sddls.push(...(await ask(paths)));
      known = { stamp, sddls };
      return sddls;
    };
  };
  const [sddlsOf, sddlsWithin] = [remembered(), remembered()];
  return {
    // Windows says where ProgramData is once, for the app and its Host together: only it knows of a
    // lock that lies elsewhere. Until it did, it is where every Windows has it that nobody set up in
    // another way, for a computer without a company never waits for this.
    directory: async () => {
      programData ??= askWindows(supervisor, []).then((answer) => (said = answer.programData));
      const directory = await programData.catch(() => {
        programData = undefined;
        return win32.join(win32.parse(windowsSystemRoot(process.env)).root, "ProgramData");
      });
      return win32.join(directory, "Opensteer", "system");
    },
    access: async (parent, folder) => {
      const [above = "", own = ""] = await sddlsOf([parent, folder]);
      return {
        controlled: administratorsOnly(above) && administratorsOnly(own),
        strangers: strangersOwn(own),
      };
    },
    // Each entry has an owner and access list of its own, and Windows is asked for all at once.
    rule: () => true,
    controlled: async (entries) => (await sddlsWithin(entries)).every(administratorsOnly),
    environment: () => ({ [programDataVariable]: said ?? "" }),
  };
}

/** This computer's. `supervisor` is the process supervisor, where the environment doesn't name it. */
export const systemFolderPlace = (supervisor?: string): SystemFolderPlace =>
  process.platform === "win32" ? windowsPlace(supervisor) : posix;

/** Whether there is a folder at `path`, as `lstat` sees it: a link is one that was replaced. */
export async function folderAt(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}
