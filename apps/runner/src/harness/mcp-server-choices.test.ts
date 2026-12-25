import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  boundedMcpServers,
  readMcpServerChoices,
  updateMcpServerChoices,
} from "./mcp-server-choices.js";

let root: string;
let account: { profileDirectory: string };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opensteer-mcp-choices-"));
  account = { profileDirectory: join(root, "account") };
});
afterEach(() => rm(root, { force: true, recursive: true }));

describe("which MCP servers an account leaves out", () => {
  it("loads every server until one is turned off, and again once it is turned on", async () => {
    expect(await readMcpServerChoices(account)).toEqual({ off: [], revision: 0 });
    await updateMcpServerChoices(account, { enabled: false, name: "plugin:vercel:vercel" });
    await updateMcpServerChoices(account, { enabled: false, name: "natural" });
    await updateMcpServerChoices(account, { enabled: false, name: "natural" });
    expect((await readMcpServerChoices(account)).off).toEqual(["plugin:vercel:vercel", "natural"]);
    await updateMcpServerChoices(account, { enabled: true, name: "plugin:vercel:vercel" });
    expect(await readMcpServerChoices(account)).toEqual({ off: ["natural"], revision: 4 });
  });

  it("starts engines anew after a server is signed in to, with the same servers", async () => {
    await updateMcpServerChoices(account, { enabled: false, name: "natural" });
    await updateMcpServerChoices(account);
    expect(await readMcpServerChoices(account)).toEqual({ off: ["natural"], revision: 2 });
  });

  it("keeps every one of several changes made at once", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `server-${index}`);
    await Promise.all(
      names.map((name) => updateMcpServerChoices(account, { enabled: false, name })),
    );
    const { off, revision } = await readMcpServerChoices(account);
    expect([...off].sort()).toEqual([...names].sort());
    expect(revision).toBe(names.length);
  });

  it("goes on after a change that could not be saved", async () => {
    await expect(
      updateMcpServerChoices(account, { enabled: false, name: "x".repeat(257) }),
    ).rejects.toThrow();
    await updateMcpServerChoices(account, { enabled: false, name: "natural" });
    expect((await readMcpServerChoices(account)).off).toEqual(["natural"]);
  });

  it("reads a damaged file as nothing chosen, and replaces it", async () => {
    await updateMcpServerChoices(account, { enabled: false, name: "natural" });
    const file = join(account.profileDirectory, "mcp-servers.json");
    await writeFile(file, "{");
    expect(await readMcpServerChoices(account)).toEqual({ off: [], revision: 0 });
    await updateMcpServerChoices(account, { enabled: false, name: "codex" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ off: ["codex"], revision: 1 });
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
  });
});

describe("what an engine says about its servers", () => {
  it("never repeats what a server was started with", () => {
    const detail = [
      "401 from https://me:hunter2@docs.example/mcp?api_key=abc123&team=7",
      "headers: Authorization: Bearer eyJhbGciOi.x.y",
      '{"client_secret":"s3cr3t"} env VALUE=from-the-environment',
    ].join("\n");
    const [server] = boundedMcpServers(
      [{ detail, name: "docs", status: "failed", title: "docs" }],
      ["from-the-environment"],
    );
    for (const secret of ["hunter2", "abc123", "eyJhbGciOi", "s3cr3t", "from-the-environment"])
      expect(server!.detail).not.toContain(secret);
    expect(server!.detail).toContain("docs.example/mcp");
    expect(server!.detail).toContain("team=7");
  });

  it("fits one line, and leaves out what can't be shown", () => {
    expect(
      boundedMcpServers([
        { detail: `  spawn\n\n npx ${"x".repeat(400)}`, name: "a", status: "failed", title: "a" },
        { name: "b", status: "on", title: "  \n " },
        { name: "", status: "on", title: "nameless" },
        { detail: " \n ", name: "c", status: "failed", title: "c" },
      ]),
    ).toEqual([
      { detail: `spawn npx ${"x".repeat(290)}`, name: "a", status: "failed", title: "a" },
      { name: "b", status: "on", title: "b" },
      { name: "c", status: "failed", title: "c" },
    ]);
  });
});
