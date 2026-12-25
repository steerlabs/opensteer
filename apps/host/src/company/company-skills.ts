import { storePluginSnapshot } from "@opensteer/agent-plugins";
import type { CompanyRules } from "@opensteer/core";
import type { Company } from "@opensteer/database";
import {
  companySkillsNamespace,
  companySkillsPackageId,
  type RunPluginsPlan,
} from "@opensteer/protocol";
import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";

type Versions = RunPluginsPlan["versions"];

/** A computer fetches a package soon after the Run that names it, also when newer rules came. */
const keptPackages = 8;
/** How long one no Run names any more is still there for that: a Run waits a minute for it. */
const graceMs = 2 * 60_000;

/**
 * The company's skills as one package, stored once for each content in a directory of its own and
 * delivered like those of the plugins. Every Run names the one in force when it is dispatched and
 * keeps it; its computer waits for it (`resolveCachedRunPlugins`). What the company takes back, or
 * leaves behind as access ends, is deleted here.
 */
export class CompanySkills {
  readonly #company: Company;
  readonly #directory: string;
  readonly #onError: (error: unknown) => void;
  #stored: { readonly skills: CompanyRules["skills"]; readonly root: Promise<string> } | undefined;
  /** What is stored, and for which rules; written and deleted one after the other. */
  readonly #packages = new Map<string, CompanyRules["skills"]>();
  #turn: Promise<unknown> = Promise.resolve();
  #recent: Versions = [];

  constructor(options: {
    readonly company: Company;
    readonly packageDirectory: string;
    readonly onError: (error: unknown) => void;
  }) {
    this.#company = options.company;
    this.#directory = options.packageDirectory;
    this.#onError = options.onError;
    this.#company.subscribe(() => {
      if (!this.#packages.size) return;
      const before = [...this.#packages.keys()];
      const clean = () => void this.#keepOnlyCurrent(before).catch(this.#onError);
      const { rules = null, suspended = false } = this.#company.current ?? {};
      // Access ended: at once, since a Home without a company never looks here again.
      if (!rules && !suspended) clean();
      else setTimeout(clean, graceMs).unref();
    });
  }

  /** The packages a computer may still ask for. */
  get recent(): Versions {
    return this.#recent;
  }

  /** Where a package of the company's is, for the computers that fetch it; undefined for others. */
  directoryOf(digest: string): string | undefined {
    return this.#packages.has(digest) ? join(this.#directory, digest) : undefined;
  }

  /** As a Home with a company starts: nobody waits for what an earlier one left. */
  async start(): Promise<void> {
    await this.#keepOnlyCurrent(await namesIn(this.#directory));
  }

  async current(): Promise<Versions> {
    const skills = this.#company.current?.rules?.skills;
    if (!skills?.size) return [];
    if (this.#stored?.skills !== skills) {
      const root = this.#exclusive(async () => {
        const path = await storePluginSnapshot(this.#directory, files(skills));
        this.#packages.set(basename(path), skills);
        return path;
      });
      const stored = { skills, root };
      // A failure is this caller's to hear; the next one tries again.
      stored.root.catch(() => {
        if (this.#stored === stored) this.#stored = undefined;
      });
      this.#stored = stored;
    }
    const digest = basename(await this.#stored.root);
    const version = { pluginId: companySkillsPackageId, name: companySkillsNamespace, digest };
    if (this.#recent.at(-1)?.digest !== digest)
      this.#recent = [...this.#recent.filter((other) => other.digest !== digest), version].slice(
        -keptPackages,
      );
    return [version];
  }

  /** Deletes those of `names` that hold anything but the skills in force. */
  async #keepOnlyCurrent(names: readonly string[]): Promise<void> {
    if (!names.length) return;
    await this.current();
    await this.#exclusive(async () => {
      const skills = this.#company.current?.rules?.skills;
      for (const name of names) {
        if (skills?.size && this.#packages.get(name) === skills) continue;
        this.#packages.delete(name);
        this.#recent = this.#recent.filter(({ digest }) => digest !== name);
        // A scanner may hold a file on Windows for a moment, and nobody comes back for it.
        await rm(join(this.#directory, name), {
          force: true,
          recursive: true,
          maxRetries: 5,
          retryDelay: 200,
        });
      }
    });
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#turn.then(work, work);
    this.#turn = run.catch(() => undefined);
    return run;
  }
}

const namesIn = (directory: string) =>
  readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });

function files(skills: CompanyRules["skills"]) {
  return [...skills].flatMap(([name, skill]) =>
    [...skill].map(([path, content]) => ({
      bytes: Buffer.from(content),
      mode: 0o600,
      path: `skills/${name}/${path}`,
    })),
  );
}
