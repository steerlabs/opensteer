import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { harnessCatalog, type HarnessKind } from "@opensteer/core";

export type AmbientWatchEventKind = "credential" | "install";

export interface AmbientCredentialWatcherOptions {
  readonly debounceMs?: number;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly onChanged: (driverKind: HarnessKind, kind: AmbientWatchEventKind) => void;
}

interface WatchedTarget {
  readonly directory: string;
  readonly driverKind: HarnessKind;
  readonly fileName: string | null;
  readonly kind: AmbientWatchEventKind;
}

/** Claude Code's own file grows with every project it was used in. */
const maxHashedCredentialBytes = 8 * 1024 * 1024;
const isWindows = process.platform === "win32";

function installFileNames(command: string): readonly string[] {
  if (isWindows) {
    return [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`, `${command}.com`];
  }
  return [command];
}

function fileNamesMatch(expected: string, actual: string): boolean {
  return isWindows ? expected.toLowerCase() === actual.toLowerCase() : expected === actual;
}

function catalogCommand(entry: (typeof harnessCatalog)[number]): string | undefined {
  if (entry.runtime.shape === "installed") return entry.runtime.command;
  if ("installed" in entry) return entry.installed.command;
  return undefined;
}

function directoryIdentity(directory: string): string | null {
  try {
    const stat = statSync(directory);
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return null;
  }
}

/**
 * What says who is signed in, in files where an engine also keeps everything else: the counters
 * and caches Claude Code writes all day, and the sign-ins of MCP servers. True leaves an entry
 * out, wherever in the file it is.
 */
const besideTheAccount: Partial<
  Record<HarnessKind, Readonly<Record<string, (key: string, topLevel: boolean) => boolean>>>
> = {
  claude: {
    ".claude.json": (key, topLevel) =>
      topLevel
        ? !["oauthAccount", "primaryApiKey", "customApiKeyResponses"].includes(key)
        : key === "profileFetchedAt",
    ".credentials.json": (key, topLevel) => topLevel && key.startsWith("mcp"),
  },
  muse: { "auth.json": (key) => key.startsWith("mcp_oauth") },
};

function accountPart({ driverKind, fileName }: WatchedTarget, content: Buffer): Buffer | string {
  const isBeside = fileName ? besideTheAccount[driverKind]?.[fileName] : undefined;
  if (!isBeside) return content;
  try {
    const document = JSON.parse(content.toString("utf8")) as unknown;
    return JSON.stringify(document, function (this: unknown, key, value: unknown) {
      return key !== "" && isBeside(key, this === document) ? undefined : value;
    });
  } catch {
    return content;
  }
}

/**
 * Computes a cheap fingerprint for a watched file target so identical-content
 * atomic rewrites (e.g. Muse Code rewriting keychain-backed `auth.json` during
 * routine inspection) do not look like external credential changes.
 */
function targetFingerprint(target: WatchedTarget): string | null {
  if (target.fileName === null) return null;
  const fullPath = join(target.directory, target.fileName);
  try {
    if (target.kind === "install") {
      const stat = lstatSync(fullPath);
      const linkTarget = stat.isSymbolicLink() ? readlinkSync(fullPath) : "";
      return `install:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${linkTarget}`;
    }
    const stat = statSync(fullPath);
    if (!stat.isFile()) return `other:${stat.mode}`;
    if (stat.size > maxHashedCredentialBytes) {
      return `large:${stat.size}:${stat.mtimeMs}`;
    }
    const content = readFileSync(fullPath);
    const account = accountPart(target, content);
    // An engine may create the file for a sign-in to an MCP server alone.
    if (account === "{}") return "missing";
    return `sha256:${createHash("sha256").update(account).digest("hex")}`;
  } catch {
    return "missing";
  }
}

function resolveWatchTargets(
  homeDirectory: string,
  environment: NodeJS.ProcessEnv,
): readonly WatchedTarget[] {
  const targets: WatchedTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (
    driverKind: HarnessKind,
    fullPath: string,
    kind: AmbientWatchEventKind,
    watchDirectoryDirectly = false,
  ) => {
    const resolved = resolve(fullPath);
    const directory = watchDirectoryDirectly ? resolved : dirname(resolved);
    const fileName = watchDirectoryDirectly ? null : basename(resolved);
    const key = `${driverKind}\0${kind}\0${directory}\0${isWindows ? (fileName?.toLowerCase() ?? "") : (fileName ?? "")}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ directory, driverKind, fileName, kind });
  };

  const pathDirs = (environment.PATH ?? environment.Path ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isAbsolute(entry) && directoryIdentity(entry) !== null);
  for (const entry of harnessCatalog) {
    const paths = "credentialPaths" in entry ? entry.credentialPaths : undefined;
    if (paths) {
      for (const relativePath of paths) {
        const fullPath = isAbsolute(relativePath)
          ? relativePath
          : join(homeDirectory, relativePath);
        const isDirHint = relativePath.endsWith("/cache") || relativePath.endsWith("\\cache");
        addTarget(entry.kind, fullPath, "credential", isDirHint);
      }
    }
    const command = catalogCommand(entry);
    const installDirs = "installDirectories" in entry ? entry.installDirectories : undefined;
    if (installDirs) {
      for (const relativeDir of installDirs) {
        const fullDir = isAbsolute(relativeDir) ? relativeDir : join(homeDirectory, relativeDir);
        if (command) {
          for (const fileName of installFileNames(command)) {
            addTarget(entry.kind, join(fullDir, fileName), "install", false);
          }
        } else {
          addTarget(entry.kind, fullDir, "install", true);
        }
      }
    }
    if (command) {
      for (const dir of pathDirs) {
        for (const fileName of installFileNames(command)) {
          addTarget(entry.kind, join(dir, fileName), "install", false);
        }
      }
    }
  }

  // Respect explicit engine home environment overrides too.
  const customHomes: readonly {
    readonly driverKind: HarnessKind;
    readonly envVar: string;
    readonly files: readonly string[];
  }[] = [
    { driverKind: "codex", envVar: "CODEX_HOME", files: ["auth.json", "config.toml"] },
    {
      driverKind: "claude",
      envVar: "CLAUDE_CONFIG_DIR",
      files: [".credentials.json", "settings.json"],
    },
    { driverKind: "copilot", envVar: "COPILOT_HOME", files: ["config.json"] },
    { driverKind: "grok", envVar: "GROK_HOME", files: ["auth.json", "config.json"] },
    {
      driverKind: "fx",
      envVar: "FX_HOME",
      files: ["auth.json", "credentials.json", "settings.json"],
    },
    { driverKind: "cursor", envVar: "CURSOR_CONFIG_DIR", files: ["cli-config.json", "auth.json"] },
    { driverKind: "pi", envVar: "PI_CODING_AGENT_DIR", files: ["auth.json"] },
    { driverKind: "muse", envVar: "XDG_CONFIG_HOME", files: [join("muse", "auth.json")] },
    { driverKind: "muse", envVar: "XDG_DATA_HOME", files: [join("muse", "auth.json")] },
  ];
  for (const custom of customHomes) {
    const dir = environment[custom.envVar]?.trim();
    if (!dir) continue;
    for (const file of custom.files) addTarget(custom.driverKind, join(dir, file), "credential");
  }

  return targets;
}

/** Finds the nearest existing ancestor directory for a missing path, plus the missing child name directly under it. */
function nearestExistingAncestor(
  targetDirectory: string,
): { readonly ancestor: string; readonly childName: string } | null {
  let current = targetDirectory;
  let parent = dirname(current);
  while (parent !== current) {
    if (existsSync(parent)) {
      return { ancestor: parent, childName: basename(current) };
    }
    current = parent;
    parent = dirname(current);
  }
  return null;
}

/**
 * Watches ambient CLI credential, settings, and install directories on disk so
 * installing a CLI externally (`~/.fx/bin/fx`) or signing in externally
 * (`fx login`, `claude auth login`, `codex login`, `kiro-cli login`, etc.)
 * immediately notifies the Runner — even when the target directory did not
 * exist at startup (by watching its nearest existing ancestor until created).
 */
export class AmbientCredentialWatcher {
  readonly #debounceMs: number;
  readonly #onChanged: (driverKind: HarnessKind, kind: AmbientWatchEventKind) => void;
  readonly #watchers = new Map<
    string,
    { readonly identity: string; readonly watcher: FSWatcher }
  >();
  readonly #ancestorWatchers = new Map<
    string,
    {
      readonly watcher: FSWatcher;
      readonly children: Map<string, WatchedTarget[]>;
    }
  >();
  readonly #timers = new Map<
    HarnessKind,
    {
      readonly timer: ReturnType<typeof setTimeout>;
      readonly unhashedKinds: Set<AmbientWatchEventKind>;
    }
  >();
  readonly #targetsByDirectory = new Map<string, WatchedTarget[]>();
  readonly #targetsByDriver = new Map<HarnessKind, WatchedTarget[]>();
  readonly #acknowledgedFingerprints = new Map<WatchedTarget, string>();
  #startupReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;

  constructor(options: AmbientCredentialWatcherOptions) {
    this.#debounceMs = options.debounceMs ?? 400;
    this.#onChanged = options.onChanged;
    const homeDirectory =
      options.homeDirectory ??
      options.environment?.HOME ??
      options.environment?.USERPROFILE ??
      homedir();
    const environment = options.environment ?? process.env;
    for (const target of resolveWatchTargets(homeDirectory, environment)) {
      const existing = this.#targetsByDirectory.get(target.directory) ?? [];
      existing.push(target);
      this.#targetsByDirectory.set(target.directory, existing);
      const driverTargets = this.#targetsByDriver.get(target.driverKind) ?? [];
      driverTargets.push(target);
      this.#targetsByDriver.set(target.driverKind, driverTargets);
      const initialFingerprint = targetFingerprint(target);
      if (initialFingerprint !== null) {
        this.#acknowledgedFingerprints.set(target, initialFingerprint);
      }
    }
    this.syncWatchers();
    // Reconcile once after OS watchers settle so files or directories created
    // immediately after `fs.watch` attaches are never dropped by startup latency.
    this.#startupReconcileTimer = setTimeout(
      () => {
        this.#startupReconcileTimer = null;
        if (this.#closed) return;
        this.syncWatchers();
        for (const targets of this.#targetsByDirectory.values()) {
          for (const target of targets) {
            if (target.fileName !== null) this.#handleTargetEvent(target);
          }
        }
      },
      Math.max(this.#debounceMs, 100),
    );
    this.#startupReconcileTimer.unref?.();
  }

  /**
   * Attaches direct watchers for existing target directories and ancestor
   * watchers for missing directories so first-time CLI installs and initial
   * logins are never missed.
   */
  syncWatchers(): void {
    if (this.#closed) return;
    const pendingAncestors = new Map<string, Map<string, WatchedTarget[]>>();

    for (const [directory, targets] of this.#targetsByDirectory) {
      const identity = directoryIdentity(directory);
      const existing = this.#watchers.get(directory);
      if (existing) {
        if (identity !== null && existing.identity === identity) continue;
        try {
          existing.watcher.close();
        } catch {
          // Ignore close errors.
        }
        this.#watchers.delete(directory);
      }
      if (identity !== null) {
        try {
          const watcher = watch(directory, { persistent: false }, (_eventType, filename) => {
            const changedName = typeof filename === "string" ? filename : null;
            for (const target of targets) {
              if (
                target.fileName === null ||
                changedName === null ||
                fileNamesMatch(target.fileName, changedName)
              ) {
                this.#handleTargetEvent(target);
              }
            }
          });
          watcher.on("error", () => {
            watcher.close();
            this.#watchers.delete(directory);
          });
          this.#watchers.set(directory, { identity, watcher });
        } catch {
          // Directory may be unreadable or transient; skip quietly.
        }
        continue;
      }

      const missing = nearestExistingAncestor(directory);
      if (!missing) continue;
      let children = pendingAncestors.get(missing.ancestor);
      if (!children) {
        children = new Map();
        pendingAncestors.set(missing.ancestor, children);
      }
      const list = children.get(missing.childName) ?? [];
      list.push(...targets);
      children.set(missing.childName, list);
    }

    // Reconcile ancestor watchers: drop ancestors no longer needed, update/add active ones.
    for (const [ancestor, entry] of this.#ancestorWatchers) {
      const nextChildren = pendingAncestors.get(ancestor);
      if (!nextChildren) {
        try {
          entry.watcher.close();
        } catch {
          // Ignore close errors.
        }
        this.#ancestorWatchers.delete(ancestor);
      } else {
        entry.children.clear();
        for (const [child, targets] of nextChildren) {
          entry.children.set(child, targets);
        }
      }
    }

    for (const [ancestor, children] of pendingAncestors) {
      if (this.#ancestorWatchers.has(ancestor)) continue;
      const childrenMap = new Map(children);
      try {
        const watcher = watch(ancestor, { persistent: false }, (_eventType, filename) => {
          const changedName = typeof filename === "string" ? filename : null;
          let matchingTargets: WatchedTarget[];
          if (changedName === null) {
            matchingTargets = [...childrenMap.values()].flat();
          } else {
            matchingTargets = [];
            for (const [child, targets] of childrenMap) {
              if (fileNamesMatch(child, changedName)) matchingTargets.push(...targets);
            }
          }
          if (matchingTargets.length === 0) return;
          // Promote newly created child directories immediately before scheduling callbacks.
          this.syncWatchers();
          for (const target of matchingTargets) {
            if (existsSync(target.directory)) {
              // Schedule a debounced fingerprint check rather than checking immediately,
              // so files written right after `mkdir` while the new direct watcher is
              // still attaching are reliably observed.
              this.#schedule(target.driverKind, target.kind, target.fileName === null);
            }
          }
        });
        watcher.on("error", () => {
          watcher.close();
          this.#ancestorWatchers.delete(ancestor);
        });
        this.#ancestorWatchers.set(ancestor, { watcher, children: childrenMap });
      } catch {
        // Ancestor may be unwritable or unreadable; skip quietly.
      }
    }
  }

  #handleTargetEvent(target: WatchedTarget): void {
    const fingerprint = targetFingerprint(target);
    if (fingerprint === null) {
      this.#schedule(target.driverKind, target.kind, true);
      return;
    }
    if (this.#acknowledgedFingerprints.get(target) === fingerprint) return;
    this.#schedule(target.driverKind, target.kind, false);
  }

  #schedule(driverKind: HarnessKind, kind: AmbientWatchEventKind, unhashed: boolean): void {
    if (this.#closed) return;
    const previous = this.#timers.get(driverKind);
    const unhashedKinds = new Set(previous?.unhashedKinds);
    if (unhashed) unhashedKinds.add(kind);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      const current = this.#timers.get(driverKind);
      this.#timers.delete(driverKind);
      if (this.#closed || !current) return;
      let credentialChanged = current.unhashedKinds.has("credential");
      let installChanged = current.unhashedKinds.has("install");
      for (const target of this.#targetsByDriver.get(driverKind) ?? []) {
        const fingerprint = targetFingerprint(target);
        if (fingerprint === null) continue;
        if (this.#acknowledgedFingerprints.get(target) !== fingerprint) {
          this.#acknowledgedFingerprints.set(target, fingerprint);
          if (target.kind === "credential") credentialChanged = true;
          else installChanged = true;
        }
      }
      // Preserve "credential" if both an install-dir and credential event land in the same debounce burst.
      if (credentialChanged) this.#onChanged(driverKind, "credential");
      else if (installChanged) this.#onChanged(driverKind, "install");
    }, this.#debounceMs);
    timer.unref?.();
    this.#timers.set(driverKind, { timer, unhashedKinds });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#startupReconcileTimer !== null) {
      clearTimeout(this.#startupReconcileTimer);
      this.#startupReconcileTimer = null;
    }
    for (const entry of this.#timers.values()) clearTimeout(entry.timer);
    this.#timers.clear();
    for (const { watcher } of this.#watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    this.#watchers.clear();
    for (const entry of this.#ancestorWatchers.values()) {
      try {
        entry.watcher.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    this.#ancestorWatchers.clear();
  }
}
