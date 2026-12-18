import { resolveSettings, type Settings } from "@anthropic-ai/claude-agent-sdk";
import { isolateEngineHome, type HarnessSessionContext } from "@opensteer/harness";
import { join, resolve } from "node:path";

type Hooks = NonNullable<Settings["hooks"]>;
type Hook = Hooks[string][number]["hooks"][number];

// Exec hooks must retain literal argv and inherit the SDK's stdin and stdout.
const execHook = `
const [cwd, command, ...args] = process.argv.slice(1);
const result = require("node:child_process").spawnSync(command, args, {
  cwd, env: { ...process.env, CLAUDE_PROJECT_DIR: cwd }, stdio: "inherit"
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);`;

function expandProjectDir(value: string, cwd: string): string {
  return value.replaceAll("${CLAUDE_PROJECT_DIR}", cwd);
}

function inWorkspace(hook: Hook, cwd: string, nodeExecutable: string): Hook {
  if (hook.type !== "command") return hook;
  if (hook.args) {
    // Claude CLI substitutes ${CLAUDE_PROJECT_DIR} with projectConfigRoot before
    // invoking exec-form hooks, so resolve it to the real workspace path ourselves.
    return {
      ...hook,
      command: nodeExecutable,
      args: [
        "-e",
        execHook,
        "--",
        cwd,
        expandProjectDir(hook.command, cwd),
        ...hook.args.map((arg) => expandProjectDir(arg, cwd)),
      ],
    };
  }
  // The SDK points hooks at projectConfigRoot, which may be our synthetic skill catalog.
  const shell = hook.shell ?? (process.platform === "win32" ? "powershell" : "bash");
  if (shell === "powershell") {
    const path = `'${cwd.replaceAll("'", "''")}'`;
    return {
      ...hook,
      shell,
      command: `Set-Location -LiteralPath ${path} -ErrorAction Stop; $env:CLAUDE_PROJECT_DIR=${path}; ${hook.command}`,
    };
  }
  const path = `'${cwd.replaceAll("'", `'"'"'`)}'`;
  return {
    ...hook,
    command: `cd ${path} && export CLAUDE_PROJECT_DIR=${path} || exit 1; ${hook.command}`,
  };
}

export async function claudeHookSettings(
  context: HarnessSessionContext,
  nodeExecutable = process.execPath,
): Promise<Pick<Settings, "hooks" | "disableAllHooks">> {
  // A worker's workspace is on another filesystem.
  if (context.worker || isolateEngineHome(context) || context.accessMode !== "full-access")
    return { disableAllHooks: true };

  const cwd = context.workspacePath;
  const { effective, sources } = await resolveSettings({
    cwd,
    settingSources: ["project", "local"],
  });
  if (effective.disableAllHooks) return { disableAllHooks: true };

  const hooks: Hooks = Object.create(null);
  for (const { source, settings, path } of sources) {
    if (source !== "project" && source !== "local") continue;
    const file = source === "project" ? "settings.json" : "settings.local.json";
    if (!path || resolve(path) !== join(cwd, ".claude", file)) continue;
    for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
      for (const group of groups) {
        (hooks[event] ??= []).push({
          ...group,
          hooks: group.hooks.map((hook) => inWorkspace(hook, cwd, nodeExecutable)),
        });
      }
    }
  }
  return Object.keys(hooks).length ? { hooks } : { disableAllHooks: true };
}
