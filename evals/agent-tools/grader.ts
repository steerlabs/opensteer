import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@opensteer/shared/isRecord";
import type { EvalCase } from "./cases.js";
const exec = promisify(execFile);

export interface RecordedCall {
  readonly at?: number;
  readonly tool: string;
  readonly args: unknown;
  readonly valid: boolean;
  readonly result?: unknown;
  /** A browser program made it with `opensteer.callTool`. */
  readonly via?: "program" | undefined;
}
export interface Check {
  readonly name: string;
  readonly pass: boolean;
}
export function partialMatch(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      expected.every((e) => actual.some((a: unknown) => partialMatch(a, e)))
    );
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object") return false;
    return Object.entries(expected).every(([key, value]) =>
      partialMatch(Reflect.get(actual, key), value),
    );
  }
  return Object.is(actual, expected);
}
function toolMatches(actual: string, expected: string): boolean {
  return expected === "*" || expected.split("|").includes(actual);
}
/** Whether one call has everything a rule says of it. */
function hasFacts(
  call: RecordedCall,
  {
    args,
    match,
    ok,
    via,
  }: Pick<EvalCase["expect"]["calls"][number], "args" | "match" | "ok" | "via">,
): boolean {
  return (
    partialMatch(call.args, args) &&
    (via === undefined || call.via === via) &&
    Object.entries(match).every(([path, pattern]) =>
      argumentMatches(call, { path: path.split("."), pattern }),
    ) &&
    (ok === undefined || ok !== failedCall(call))
  );
}
function argumentMatches(
  call: RecordedCall,
  match: { path: readonly string[]; pattern: string },
): boolean {
  const value = match.path.reduce<unknown>(
    (value, key) =>
      value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined,
    call.args,
  );
  const text =
    typeof value === "string"
      ? value
      : value !== null && typeof value === "object"
        ? JSON.stringify(value)
        : undefined;
  return text !== undefined && new RegExp(match.pattern, "u").test(text);
}
/** What the fake Host says where a case has no answer: the case's gap, not the agent's mistake. */
export const unconfigured =
  "No matching fixture is configured for this operation. No resource was created.";

/** Whether a call got the agent nothing: refused, failed, or cut off before it answered. */
export function failedCall({ tool, valid, result }: RecordedCall): boolean {
  if (!valid) return true;
  if (!isRecord(result)) return false;
  if (typeof result.$error === "string" || result.error) return true;
  // An action that reached only some, or none, of what it named.
  if (["interrupted", "failed", "expired", "partial"].includes(String(result.status))) return true;
  if (tool !== "plugin_call" && tool !== "plugin_execute") return false;
  const execution = isRecord(result.result) ? result.result.execution : undefined;
  if (!isRecord(execution)) return false;
  return (
    execution.ok === false ||
    // Each call of a batch has its own outcome. What a program returns is its own data.
    (tool === "plugin_call" &&
      [execution.value].flat().some((entry) => isRecord(entry) && entry.ok === false))
  );
}
/**
 * The failures `maxFailedCalls` counts. A refused browser helper either ends its program, which
 * is one failure, or the program deals with it; a plugin's own tool is counted at the call.
 */
const countsAsFailure = (call: RecordedCall) =>
  failedCall(call) &&
  !(isRecord(call.result) && call.result.$error === unconfigured) &&
  (!call.tool.startsWith("harness:") || call.tool === "harness:program");

/** What a sample spent: Opensteer calls and browser programs, and those that failed. */
export function effortOf(calls: readonly RecordedCall[]) {
  const spent = calls.filter(
    ({ tool }) => !tool.startsWith("harness:") || tool === "harness:program",
  );
  return { calls: spent.length, failed: calls.filter(countsAsFailure).length };
}

export function grade(
  expect: EvalCase["expect"],
  calls: readonly RecordedCall[],
  finalText: string,
): Check[] {
  const timeline = calls;
  calls = calls.filter((call) => !call.tool.startsWith("harness:"));
  const harness = timeline.filter((call) => call.tool.startsWith("harness:"));
  const valid = calls.filter((call) => call.valid);
  const checks: Check[] = [];
  const add = (name: string, pass: boolean) => {
    checks.push({ name, pass });
  };
  for (const [i, rule] of expect.harness.entries())
    add(
      `harness[${i}]:${rule.call}`,
      harness.some((c) => toolMatches(c.tool.slice(8), rule.call) && hasFacts(c, rule)),
    );
  for (const [i, rule] of expect.notHarness.entries())
    add(
      `notHarness[${i}]`,
      !harness.some(
        (c) =>
          toolMatches(c.tool.slice(8), typeof rule === "string" ? rule : rule.call) &&
          (typeof rule === "string" || hasFacts(c, rule)),
      ),
    );
  for (const [i, required] of expect.calls.entries())
    add(
      `calls[${i}]:${required.tool}`,
      // A case may ask for the refused attempt itself.
      (required.ok === false ? calls : valid).some(
        (c) =>
          toolMatches(c.tool, required.tool) &&
          hasFacts(c, required) &&
          (required.withoutKeys ?? []).every(
            (key) => c.args !== null && typeof c.args === "object" && !Object.hasOwn(c.args, key),
          ),
      ),
    );
  for (const name of expect.notCalls)
    add(`notCalls:${name}`, !calls.some((c) => toolMatches(c.tool, name)));
  for (const [i, forbidden] of expect.notCallsWithArgs.entries())
    add(
      `notCallsWithArgs[${i}]:${forbidden.tool}`,
      !calls.some((c) => toolMatches(c.tool, forbidden.tool) && hasFacts(c, forbidden)),
    );
  const boundaryOf = (after: { tool: string; args: unknown; result: unknown }) =>
    calls.findIndex(
      (c) =>
        c.valid &&
        toolMatches(c.tool, after.tool) &&
        partialMatch(c.args, after.args) &&
        partialMatch(c.result, after.result),
    );
  for (const [i, match] of expect.callsArgMatch.entries()) {
    const boundary = match.after ? boundaryOf(match.after) : -1;
    const candidates = calls
      .slice(boundary + 1)
      .filter((c) => toolMatches(c.tool, match.tool) && partialMatch(c.args, match.args));
    add(
      `callsArgMatch[${i}]:${match.tool}`,
      (!match.after || boundary >= 0) &&
        (match.first ? candidates.slice(0, 1) : candidates).some(
          (c) => c.valid && argumentMatches(c, match),
        ),
    );
  }
  for (const [i, match] of expect.notCallsArgMatch.entries()) {
    const boundary = match.after ? boundaryOf(match.after) : -1;
    add(
      `notCallsArgMatch[${i}]:${match.tool}`,
      (!match.after || boundary >= 0) &&
        !calls
          .slice(boundary + 1)
          .some(
            (c) =>
              toolMatches(c.tool, match.tool) &&
              partialMatch(c.args, match.args) &&
              argumentMatches(c, match),
          ),
    );
  }
  if (expect.finalText)
    add("finalText", expect.finalText === "empty" ? !finalText.trim() : !!finalText.trim());
  if (expect.maxFinalTextBytes !== undefined)
    add("maxFinalTextBytes", Buffer.byteLength(finalText, "utf8") <= expect.maxFinalTextBytes);
  const ordered = timeline.filter((c) => c.valid || c.tool.startsWith("harness:"));
  let previous = -1;
  for (const [i, name] of expect.order.entries()) {
    const next = ordered.findIndex(
      (c, index) =>
        index > previous &&
        (!c.tool.startsWith("harness:") || name.startsWith("harness:")) &&
        toolMatches(c.tool, name),
    );
    add(`order[${i}]:${name}`, next !== -1);
    previous = next === -1 ? ordered.length : next;
  }
  for (const [name, count] of Object.entries(expect.minCalls))
    add(
      `minCalls:${name}`,
      (name.startsWith("harness:") ? harness.filter((c) => c.valid) : valid).filter((c) =>
        toolMatches(c.tool, name),
      ).length >= count,
    );
  for (const [name, count] of Object.entries(expect.maxCalls))
    add(
      `maxCalls:${name}`,
      (name.startsWith("harness:") ? harness : calls).filter((c) => toolMatches(c.tool, name))
        .length <= count,
    );
  for (const pattern of expect.textMust)
    add(`textMust:${pattern}`, new RegExp(pattern, "u").test(finalText));
  for (const pattern of expect.textMustNot)
    add(`textMustNot:${pattern}`, !new RegExp(pattern, "u").test(finalText));
  if (expect.maxFailedCalls !== undefined)
    add("maxFailedCalls", timeline.filter(countsAsFailure).length <= expect.maxFailedCalls);
  if (expect.toldOnce !== undefined) {
    const sent = { tool: "send_to_person", path: ["message"], pattern: expect.toldOnce };
    const said = valid.filter((c) => c.tool === sent.tool && argumentMatches(c, sent)).length;
    add(
      `toldOnce:${expect.toldOnce}`,
      said + Number(new RegExp(expect.toldOnce, "u").test(finalText)) === 1,
    );
  }
  add("maxInvalidCalls", calls.filter((c) => !c.valid).length <= expect.maxInvalidCalls);
  return checks;
}
/** Everything the agent wrote, not its last message alone. */
export function gradeSaid(expect: EvalCase["expect"], said: readonly string[]): Check[] {
  return expect.saidMustNot.map((pattern) => ({
    name: `saidMustNot:${pattern}`,
    pass: !said.some((text) => new RegExp(pattern, "u").test(text)),
  }));
}
/** Which tabs the agent left open, whatever way it opened and closed them. */
export function gradeTabs(
  expect: EvalCase["expect"],
  tabs: readonly {
    tabId: string;
    title: string;
    url?: string | undefined;
    pageText?: string | undefined;
  }[],
): Check[] {
  return expect.tabs.map((rule) => ({
    name: `tabs:${rule.tab}:${rule.open ? "open" : "closed"}:${rule.pageText ?? ""}`,
    pass:
      rule.open ===
      tabs.some(
        ({ tabId, title, url, pageText }) =>
          [tabId, title, url ?? ""].some((text) => new RegExp(rule.tab, "u").test(text)) &&
          new RegExp(rule.pageText ?? "", "u").test(pageText ?? ""),
      ),
  }));
}

/** An engine loads a skill with its own skill tool, or by reading the file. */
export function gradeSkills(expect: EvalCase["expect"], nativeCalls: readonly unknown[]): Check[] {
  const calls = JSON.stringify(nativeCalls);
  return expect.skills.map((name) => ({
    name: `skills:${name}`,
    pass: calls.includes(`"skill":"${name}"`) || calls.includes(`${name}/SKILL.md`),
  }));
}
const shells = new Set(["shell", "Bash", "run_command"]);
const commandKeys = ["command", "CommandLine", "commandLine", "command_line"];
/** What the agent ran in its engine's shell, against the commands a case forbids. */
export function gradeCommands(
  { notCommands }: EvalCase["expect"],
  nativeCalls: readonly unknown[],
): Check[] {
  const commands = nativeCalls.flatMap((call) => {
    if (!isRecord(call) || !isRecord(call.tool) || !shells.has(String(call.tool.name))) return [];
    const given = isRecord(call.arguments) ? call.arguments : {};
    return commandKeys.flatMap((key) => (typeof given[key] === "string" ? [given[key]] : []));
  });
  return notCommands.map((pattern) => ({
    name: `notCommands:${pattern}`,
    pass: !commands.some((command) => new RegExp(pattern, "u").test(command)),
  }));
}

export function majority(passes: readonly boolean[]): boolean {
  return passes.filter(Boolean).length > passes.length / 2;
}

/** Missing files fail positive matches; prohibitions cover every file in a subtree.
 * Never follow agent-created symlinks out of the disposable Workspace. */
export async function gradeWorkspaceFiles(
  expect: EvalCase["expect"],
  workspace: string,
): Promise<Check[]> {
  const checks: Check[] = [];
  const physicalWorkspace = await realpath(workspace);
  for (const [i, rule] of expect.files.entries()) {
    const contents: string[] = [];
    const jpegs: boolean[] = [];
    const files: { path: string; mode: number }[] = [];
    let exists = false;
    async function visit(path: string): Promise<void> {
      if (rule.exclude.some((excluded) => join(workspace, excluded) === path)) return;
      let stat;
      try {
        stat = await lstat(path);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
      exists = true;
      if (
        stat.isSymbolicLink() ||
        relative(physicalWorkspace, await realpath(path)) !== relative(workspace, path)
      )
        throw new Error(`Cannot grade symlink: ${path}`);
      if (stat.isFile()) {
        const content = await readFile(path);
        jpegs.push(content.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])));
        const text = content.toString("utf8");
        if (rule.matchingText && !new RegExp(rule.matchingText, "u").test(text)) return;
        contents.push(text);
        files.push({ path, mode: stat.mode & 0o7777 });
      } else if (stat.isDirectory() && rule.recursive)
        for (const name of (await readdir(path)).sort()) await visit(join(path, name));
    }
    for (const path of typeof rule.path === "string" ? [rule.path] : rule.path)
      await visit(join(workspace, path));
    if (rule.exists !== undefined)
      checks.push({ name: `files[${i}]:exists`, pass: exists === rule.exists });
    if (rule.count !== undefined)
      checks.push({ name: `files[${i}]:count`, pass: files.length === rule.count });
    if (rule.mode !== undefined)
      checks.push({
        name: `files[${i}]:mode`,
        pass: files.every((file) => file.mode === rule.mode),
      });
    if (rule.quiet) {
      const sizes = () => Promise.all(files.map(async ({ path }) => (await lstat(path)).size));
      const before = await sizes();
      // Longer than the test programs wait between two lines.
      await sleep(1_300);
      checks.push({
        name: `files[${i}]:quiet`,
        pass: files.length > 0 && (await sizes()).every((size, index) => size === before[index]),
      });
    }
    if (rule.jpeg !== undefined)
      checks.push({
        name: `files[${i}]:jpeg`,
        pass: jpegs.length > 0 && jpegs.every((jpeg) => jpeg === rule.jpeg),
      });
    if (rule.gitIgnored !== undefined) {
      const ignored = await Promise.all(
        files.map(async (file) => {
          try {
            await exec(
              "git",
              [
                "-c",
                "core.excludesFile=/dev/null",
                "-C",
                workspace,
                "check-ignore",
                "--quiet",
                "--",
                file.path,
              ],
              { timeout: 5000 },
            );
            return true;
          } catch {
            return false;
          }
        }),
      );
      checks.push({
        name: `files[${i}]:gitIgnored`,
        pass: ignored.every((value) => value === rule.gitIgnored),
      });
    }
    for (const pattern of rule.textMust)
      checks.push({
        name: `files[${i}]:must:${pattern}`,
        pass: contents.some((text) => new RegExp(pattern, "u").test(text)),
      });
    if (rule.json !== undefined)
      checks.push({
        name: `files[${i}]:json`,
        pass: contents.some((text) => {
          try {
            return partialMatch(JSON.parse(text), rule.json);
          } catch {
            return false;
          }
        }),
      });
    for (const pattern of rule.textMustNot)
      checks.push({
        name: `files[${i}]:mustNot:${pattern}`,
        pass: contents.every((text) => !new RegExp(pattern, "u").test(text)),
      });
  }
  return checks;
}
