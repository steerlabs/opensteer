#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const usage = `Usage, from a clean Opensteer checkout:
  node scripts/try.mjs web                  Build and ask the owner to switch
  node scripts/try.mjs web back BUILD_ID    Ask to undo that exact switch
  node scripts/try.mjs web SOURCE_REVISION [FROM_BUILD_ID]
                                            Build only, for an agent with native tools
  node scripts/try.mjs host                 Start an isolated Home with an empty database
  node scripts/try.mjs host image           Build only and print the local Docker image ID
  node scripts/try.mjs host check DUMP      Test migrations on an offline database copy
  node scripts/try.mjs host back TRIAL_ID   Discard this trial and its data`;

function tool(name, input) {
  const cli = resolve(import.meta.dirname, "../apps/runner/cli/opensteer-cli.mjs");
  const text = execFileSync(process.execPath, [cli, "tool", name], {
    input: JSON.stringify(input),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
  });
  return JSON.parse(text);
}

function ask(buildId, expectedActiveBuildId) {
  const command = { type: "ui.activate", platform: "web", buildId, expectedActiveBuildId };
  console.log(JSON.stringify(tool("opensteer_command", { command, onPending: "return" })));
}

function web(base, fromBuildId) {
  const automatic = !base || base === "back";
  if (automatic) {
    if (!process.env.OPENSTEER_MCP_URL || !process.env.OPENSTEER_MCP_TOKEN)
      throw new Error(
        "Use your native tools to read opensteer_state ui. Build with node scripts/try.mjs web SOURCE_REVISION [FROM_BUILD_ID], or request ui.activate with the trial's replaces and expectedActiveBuildId.",
      );
    const { view } = tool("opensteer_state", { area: "ui" });
    const { active } = view.platforms.web;
    if (base === "back") {
      if (
        !active ||
        active.buildId !== fromBuildId ||
        active.replaces === undefined ||
        active.activation !== 1
      )
        throw new Error("This trial is no longer active. Check Interface in Settings.");
      return ask(active.replaces, active.buildId);
    }
    base = view.sourceRevision;
    fromBuildId = active?.buildId;
  }
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const repo = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!repo.endsWith("/ui/opensteer/.git"))
    throw new Error("Use Agent home's ui/opensteer checkout or a worktree from it.");
  const revision = git("rev-parse", "HEAD");
  if (git("status", "--porcelain")) throw new Error("Commit your changes before building.");
  if (!/^[a-f0-9]{40}$/u.test(base) || git("merge-base", "HEAD", base) !== base)
    throw new Error("Fetch and merge the Home's sourceRevision before building.");
  const directory = mkdtempSync(join(dirname(dirname(repo)), "try-"));
  const command = {
    type: "ui.publish",
    platform: "web",
    path: `ui/${basename(directory)}`,
    activate: false,
    fromBuildId,
  };
  let keep = false;
  try {
    execFileSync(
      process.execPath,
      [
        resolve(import.meta.dirname, "../node_modules/vite/bin/vite.js"),
        "build",
        "--outDir",
        directory,
        "--sourcemap",
        "false",
        "--logLevel",
        "error",
      ],
      {
        cwd: "apps/web",
        env: { HOME: process.env.HOME, PATH: process.env.PATH, OPENSTEER_INTERFACE_BASE: base },
        stdio: "inherit",
      },
    );
    const stamp = JSON.parse(readFileSync(join(directory, "opensteer-interface.json"), "utf8"));
    if (stamp.sourceRevision !== base || stamp.customRevision !== revision)
      throw new Error("The build no longer matches the checkout.");
    if (!automatic) {
      keep = true;
      console.log(JSON.stringify({ command }));
      return;
    }
    // A lost receipt can leave a pending request that still needs these files.
    keep = true;
    const receipt = tool("opensteer_command", { command, onPending: "return" });
    keep = receipt.status === "pending";
    if (receipt.status !== "done") {
      console.log(JSON.stringify(receipt));
      return;
    }
    const { build } = receipt.result;
    if (
      build.replaces !== (fromBuildId ?? null) ||
      build.behind ||
      build.customRevision !== revision
    )
      throw new Error("The Home or its selection changed. Review the staged build in Settings.");
    console.log(
      `After confirmation, request a return with node scripts/try.mjs web back ${build.buildId}`,
    );
    ask(build.buildId, build.replaces);
  } finally {
    if (!keep) rmSync(directory, { recursive: true, force: true });
  }
}

const [mode, ...args] = process.argv.slice(2);
try {
  if (mode === "web" && args.length <= 2 && (args[0] !== "back" || args[1])) web(...args);
  else if (
    mode === "host" &&
    (!args.length ||
      (args.length === 1 && args[0] === "image") ||
      (args.length === 2 && ["check", "back"].includes(args[0])))
  ) {
    const { host } = await import("./try-host.mjs");
    await host(...args);
  } else if (mode === "--help" || mode === "-h") console.log(usage);
  else throw new Error(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = error.status || 1;
}
