import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

/**
 * A connection's grant is read for its standing in one statement only
 * (`readConnectionStanding` in resource-access.ts). Any other query that reads `grant` from `agentConnections` is listed here with why it may;
 * a new one fails until it goes through that statement or says why it need not.
 */
const allowed: Readonly<Record<string, { readonly count: number; readonly reason: string }>> = {
  "packages/database/src/resource-access.ts": {
    count: 3,
    reason:
      "readConnectionStanding decides standing. readConnectionReach lists access for the person. After admission, forgetsPluginLimits checks whether a plugin change would discard a restriction and require the person's approval. Neither of the latter two grants access.",
  },
  "packages/database/src/agent-connection-store.ts": {
    count: 9,
    reason:
      "The owner's list, token creation replay, token authentication, and the two reads for an edit before ordering a browser and under lock before saving. Plugin publication checks the active binding and locks parents and previous bindings for handover. It admits the publisher through the standing read. The hosted consent update checks for another live grant naming the new browser and only prevents marking it for one agent.",
  },
  "packages/database/src/device-driver-store.ts": {
    count: 1,
    reason:
      "Folding an iPhone screen into its phone rewrites each grant that names the screen to name the phone's. A rewrite of what the person already allowed, never an admission.",
  },
  "packages/database/src/grant-end.ts": {
    count: 1,
    reason:
      "A plugin, device or folder that ends is taken out of every grant that names it. It only narrows.",
  },
  "packages/database/src/one-plugin-migration.ts": {
    count: 1,
    reason:
      "The upgrade renames what each grant already gave to plugins and device things, before any connection is served.",
  },
  "apps/host/src/plugins/plugin-listings.ts": {
    count: 1,
    reason:
      "The Home prepares the tool lists each connected agent may find, also for one that has not finished signing in. It admits nobody: what an agent is shown and may call goes through the standing read.",
  },
};

it("reads a connection's grant for its standing in one statement only", () => {
  const repository = path.resolve(import.meta.dirname, "../../..");
  const found = new Map<string, number>();
  for (const root of ["packages/database/src", "apps/host/src"])
    for (const file of sources(path.join(repository, root))) {
      const text = readFileSync(file, "utf8");
      let count = 0;
      // Include the SQL existence checks inside updates and plugin approval decisions.
      const reads = /selectFrom\(\s*"agentConnections"\s*\)|select\s+from\s+agent_connections\b/gu;
      for (const match of text.matchAll(reads)) {
        const rest = text.slice(match.index, match.index + 1500);
        const end = /\.execute(TakeFirst(OrThrow)?)?\(\)/u.exec(rest);
        const statement = end ? rest.slice(0, end.index + end[0].length) : rest;
        if (/"grant"|"agentConnections\.grant"|selectAll\(/u.test(statement)) count += 1;
      }
      if (count > 0) found.set(path.relative(repository, file), count);
    }
  const unexplained = [...found].filter(([file, count]) => allowed[file]?.count !== count);
  const stale = Object.keys(allowed).filter((file) => !found.has(file));
  expect({ unexplained, stale }).toEqual({ unexplained: [], stale: [] });
});

function* sources(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* sources(full);
    else if (entry.name.endsWith(".ts") && !/\.test\.|test-support/u.test(entry.name)) yield full;
  }
}
