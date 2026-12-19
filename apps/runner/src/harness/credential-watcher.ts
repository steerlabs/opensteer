import { watch, existsSync, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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

function resolveWatchTargets(
  homeDirectory: string,
  environment: NodeJS.ProcessEnv,
): readonly WatchedTarget[] {
  const targets: WatchedTarget[] = [];
  const addTarget = (
    driverKind: HarnessKind,
    fullPath: string,
    kind: AmbientWatchEventKind,
    watchDirectoryDirectly = false,
  ) => {
    const resolved = resolve(fullPath);
    if (watchDirectoryDirectly) {
      targets.push({ directory: resolved, driverKind, fileName: null, kind });
    } else {
      targets.push({
        directory: dirname(resolved),
        driverKind,
        fileName: basename(resolved),
        kind,
      });
    }
  };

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
    const installDirs = "installDirectories" in entry ? entry.installDirectories : undefined;
    if (installDirs) {
      for (const relativeDir of installDirs) {
        const fullDir = isAbsolute(relativeDir) ? relativeDir : join(homeDirectory, relativeDir);
        addTarget(entry.kind, fullDir, "install", true);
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
    { driverKind: "grok", envVar: "GROK_HOME", files: ["auth.json", "config.json"] },
    {
      driverKind: "fx",
      envVar: "FX_HOME",
      files: ["auth.json", "credentials.json", "settings.json"],
    },
    { driverKind: "cursor", envVar: "CURSOR_CONFIG_DIR", files: ["cli-config.json", "auth.json"] },
    { driverKind: "pi", envVar: "PI_CODING_AGENT_DIR", files: ["auth.json"] },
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
  readonly #watchers = new Map<string, FSWatcher>();
  readonly #ancestorWatchers = new Map<
    string,
    {
      readonly watcher: FSWatcher;
      readonly children: Map<string, WatchedTarget[]>;
    }
  >();
  readonly #timers = new Map<
    HarnessKind,
    { readonly kind: AmbientWatchEventKind; readonly timer: ReturnType<typeof setTimeout> }
  >();
  readonly #targetsByDirectory = new Map<string, WatchedTarget[]>();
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
    }
    this.syncWatchers();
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
      if (this.#watchers.has(directory)) continue;
      if (existsSync(directory)) {
        try {
          const watcher = watch(directory, { persistent: false }, (_eventType, filename) => {
            const changedName = typeof filename === "string" ? filename : null;
            for (const target of targets) {
              if (
                target.fileName === null ||
                changedName === null ||
                changedName === target.fileName
              ) {
                this.#schedule(target.driverKind, target.kind);
              }
            }
          });
          watcher.on("error", () => {
            watcher.close();
            this.#watchers.delete(directory);
          });
          this.#watchers.set(directory, watcher);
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
          const matchingTargets =
            changedName !== null
              ? (childrenMap.get(changedName) ?? [])
              : [...childrenMap.values()].flat();
          if (matchingTargets.length === 0) return;
          // Promote newly created child directories immediately before scheduling callbacks.
          this.syncWatchers();
          for (const target of matchingTargets) {
            if (existsSync(target.directory)) {
              this.#schedule(target.driverKind, target.kind);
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

  #schedule(driverKind: HarnessKind, kind: AmbientWatchEventKind): void {
    if (this.#closed) return;
    const previous = this.#timers.get(driverKind);
    // Preserve "credential" if both an install-dir and credential event land in the same debounce burst.
    const mergedKind: AmbientWatchEventKind =
      previous?.kind === "credential" || kind === "credential" ? "credential" : "install";
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      this.#timers.delete(driverKind);
      if (!this.#closed) this.#onChanged(driverKind, mergedKind);
    }, this.#debounceMs);
    timer.unref?.();
    this.#timers.set(driverKind, { kind: mergedKind, timer });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of this.#timers.values()) clearTimeout(entry.timer);
    this.#timers.clear();
    for (const watcher of this.#watchers.values()) {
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
