import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith(".ts") && !/\.test\.|test-support/u.test(name) ? [path] : [];
  });
}

/** Per file, how often each pattern occurs in the non-test sources of both packages. */
function counts(pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const directory of ["apps/host/src", "packages/database/src"])
    for (const path of sources(join(root, directory))) {
      const matches = readFileSync(path, "utf8").match(pattern)?.length ?? 0;
      if (matches) found[relative(root, path)] = matches;
    }
  return found;
}

it("counts every write of a session row, raw SQL included, file by file", () => {
  expect(counts(/(?:insertInto|deleteFrom)\(\s*"browserSessions"\s*\)/gu)).toEqual({
    "packages/database/src/browser-session-store.ts": 1,
  });
  expect(counts(/updateTable\(\s*"browserSessions"\s*\)/gu)).toEqual({
    "packages/database/src/browser-session-store.ts": 2,
    "packages/database/src/browser-standard-cdp-lease.ts": 2,
    "packages/database/src/connection-disconnect.ts": 5,
    "packages/database/src/runner-store.ts": 2,
  });
  expect(counts(/(?:update|insert\s+into|delete\s+from)\s+browser_sessions\b/giu)).toEqual({
    "packages/database/src/agent-entity-migration.ts": 1,
    "packages/database/src/connection-disconnect.ts": 1,
  });
});

it("counts every call of the writers that may close a session, file by file", () => {
  expect(counts(/\btransitionBrowserSession\(/gu)).toEqual({
    "apps/host/src/browser/browser-service.ts": 11,
    "apps/host/src/browser/hosted-catalog.ts": 1,
    "packages/database/src/browser-session-store.ts": 1,
    "packages/database/src/store.ts": 2,
  });
  expect(counts(/\bcloseBrowserSession\(/gu)).toEqual({
    // The runtime also has a callback of this name for ending an authentication session.
    "apps/host/src/runtime/runtime.ts": 1,
    "apps/host/src/browser/browser-service.ts": 2,
    "packages/database/src/browser-session-store.ts": 1,
    "packages/database/src/store.ts": 2,
  });
});

it("reserves closed for the dedicated writer", () => {
  const sessions = readFileSync(
    join(root, "packages/database/src/browser-session-store.ts"),
    "utf8",
  );
  expect(sessions).toContain('readonly state: Exclude<HostedBrowserSessionState, "closed">;');
});
