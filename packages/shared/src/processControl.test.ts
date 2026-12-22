import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { startedDirectly, supervisedExitCode, windowsSupervisorDrained } from "./processControl.js";

const drained = (status: number) => 0x2f53_0000 + status;

describe("a Windows supervisor's exit code", () => {
  it.each([0, 3, 137, 255])("proves its Job drained and carries target status %i", (status) => {
    expect(windowsSupervisorDrained(drained(status))).toBe(true);
    expect(supervisedExitCode(drained(status), "win32")).toBe(status);
  });

  it.each([
    ["it gave up draining", 256],
    ["it was killed from outside", 1],
    ["it crashed", 0xc000_0005],
    ["it exited by signal", null],
    ["it is just below the tag", drained(0) - 1],
    ["it is just above the tag", drained(256)],
  ])("proves nothing when %s, and passes the code through", (_reason, code) => {
    expect(windowsSupervisorDrained(code)).toBe(false);
    expect(supervisedExitCode(code, "win32")).toBe(code);
  });

  it("is the target's own status elsewhere", () => {
    expect(supervisedExitCode(drained(3), "darwin")).toBe(drained(3));
    expect(supervisedExitCode(3, "linux")).toBe(3);
  });
});

describe("startedDirectly", () => {
  it.skipIf(process.platform === "win32")(
    "matches the file directly and through a file symlink or symlinked directory",
    () => {
      const root = mkdtempSync(join(tmpdir(), "opensteer-started-directly-"));
      try {
        const target = join(root, "entry.mjs");
        const other = join(root, "other.mjs");
        writeFileSync(target, "");
        writeFileSync(other, "");
        const fileLink = join(root, "entry-link.mjs");
        const dirLink = join(root, "dir-link");
        symlinkSync(target, fileLink);
        symlinkSync(root, dirLink);

        const targetUrl = pathToFileURL(target).href;
        expect(startedDirectly(targetUrl, target)).toBe(true);
        expect(startedDirectly(targetUrl, fileLink)).toBe(true);
        expect(startedDirectly(targetUrl, join(dirLink, "entry.mjs"))).toBe(true);
        expect(startedDirectly(pathToFileURL(fileLink).href, target)).toBe(true);
        expect(startedDirectly(targetUrl, other)).toBe(false);
        expect(startedDirectly(targetUrl, join(root, "missing.mjs"))).toBe(false);
        expect(startedDirectly(targetUrl, undefined)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
