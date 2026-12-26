import { existsSync } from "node:fs";
import { cp, mkdir, readFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  createId,
  harnessRuntimeExpectedVersion,
  ThreadIdSchema,
  ModelSelectionSchema,
  type ModelSelection,
} from "@opensteer/core";
import { toolsFor } from "@opensteer/agent-tools";
import {
  ClaudeHarnessDriver,
  claudeAgentSdk,
  inspectClaudeExecutable,
} from "@opensteer/harness-claude";
import { CodexHarnessDriver, packagedCodexExecutable } from "@opensteer/harness-codex";
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessModelDescriptor,
  HarnessSession,
  HarnessSessionContext,
} from "@opensteer/harness";
import { agentToolsPlanForRun } from "../../apps/host/src/agents/agent-tools-plan.js";
import { toolExposureForDriver } from "../../apps/host/src/mcp/tool-exposure.js";
import {
  loadAgentSkillBundle,
  planAgentSkills,
} from "../../apps/runner/src/skills/agent-skills.js";
import { resolveSkillPlan } from "../../apps/runner/src/skills/skill-plan.js";
import { discoverAgentHomeSkills } from "../../apps/runner/src/skills/agent-home-skills.js";
import { AgentHomeManager } from "../../apps/runner/src/folders/agent-home.js";
import { antigravity } from "./antigravity.js";
import { inputForCaseTurn, type EvalCase } from "./cases.js";
import { withFixtureUrls, type startFakeHost } from "./host.js";
import { isolate } from "./isolation.js";
import type { RecordedCall } from "./grader.js";
import { fingerprint } from "./report.js";

import { prepareBrowserHarness } from "./browser-harness.js";

/** Absolute, because a sample's PATH holds nothing from the person's own folders. */
const claudeExecutable =
  process.env.OPENSTEER_CLAUDE_EXECUTABLE ??
  (process.env.PATH ?? "")
    .split(delimiter)
    .map((folder) => join(folder, "claude"))
    .find(existsSync) ??
  "claude";

/** Its version, asked for once a run: with a sample's empty home, but outside the sandbox. */
let claudeInspection: ReturnType<typeof inspectClaudeExecutable> | undefined;
const inspectClaude: typeof inspectClaudeExecutable = (...given) =>
  (claudeInspection ??= inspectClaudeExecutable(...given));

// Adding an engine is one factory, with no replay prompt or native-tool copy.
const drivers: Record<"antigravity" | "claude" | "codex", () => HarnessDriver> = {
  antigravity,
  claude: () =>
    new ClaudeHarnessDriver({
      executable: claudeExecutable,
      sdk: claudeAgentSdk,
      inspectExecutable: inspectClaude,
    }),
  // The copied login carries the account's apps (Gmail, Drive, …); an eval never reaches them.
  codex: () =>
    new CodexHarnessDriver({
      launch: { executable: packagedCodexExecutable(), arguments: ["--disable", "apps"] },
    }),
};

/**
 * Tools a sample may call: the eval's own Opensteer server and the engine's native tools. Codex
 * reports its built-in MCP resource listing under `mcp:codex`; listing reads nothing, but reading
 * a resource could reach a server outside the eval. Gemini reports some of its own tools without a
 * name, as `acp`; a tool of another server keeps that server's.
 */
export function evalToolNamespace(engine: Engine, namespace: string, name: string): boolean {
  if (namespace === `mcp:${engine}`) return /^list_mcp_resource(?:s|_templates)$/u.test(name);
  if (engine === "antigravity" && namespace === "acp") return true;
  return namespace === "opensteer" || namespace === engine || namespace.startsWith(`${engine}.`);
}
export type Engine = keyof typeof drivers;

/** Codex ships with Opensteer; Claude Code is the person's own install; Google's is downloaded. */
export async function engineVersion(
  engine: Engine,
  { driver, environment }: PreparedEngine,
): Promise<string> {
  if (driver.downloadedVersion) return driver.downloadedVersion;
  if (engine === "codex") return harnessRuntimeExpectedVersion("codex");
  const inspected = await inspectClaude(claudeExecutable, environment);
  if (inspected.status !== "available") throw new Error(inspected.detail);
  return inspected.version;
}
export async function prepareEngine(
  root: string,
  engine: Engine,
  signal: AbortSignal,
  models?: readonly HarnessModelDescriptor[],
) {
  const isolation = await isolate(root, engine, signal);
  const driver = drivers[engine]();
  const instanceId = createId("harnessInstance");
  const inspection = {
    config: {},
    environment: isolation.environment,
    providerState: isolation.providerState,
    sourceId: driver.sources[0]!.sourceId,
    workingDirectory: isolation.workspace,
  };
  if ((await driver.tryPrepareFast?.({ ...inspection, signal })) === false)
    await driver.prepare?.({ ...inspection, signal });
  if (models) return { ...isolation, driver, instanceId, models };
  const inspected = await driver.inspect?.({
    ...inspection,
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });
  if (!inspected || inspected.status !== "ready")
    throw new Error(`Engine ${engine}: ${JSON.stringify(inspected)}`);
  return { ...isolation, driver, instanceId, models: inspected.models };
}
export type PreparedEngine = Awaited<ReturnType<typeof prepareEngine>>;
export async function runEngine(input: {
  prepared: PreparedEngine;
  testCase: EvalCase;
  host: Awaited<ReturnType<typeof startFakeHost>>;
  selection: ModelSelection;
  checkout: string;
  signal: AbortSignal;
  onTurnStart: () => void;
  /** After the last turn, while what the agent left running still runs. */
  onFinished: () => Promise<void>;
  onEvent: (event: HarnessEvent) => Promise<void>;
}) {
  const { prepared: p, testCase: c, host, signal } = input;
  const capabilities = {
    tabs: c.capabilities.tabs ?? true,
    pages: c.capabilities.pages ?? true,
    computerUse: c.capabilities.computerUse ?? true,
    apps: c.capabilities.apps ?? true,
  };
  // Another agent's connection or a program is offered tools alone: no guide and no skills.
  const plan =
    c.caller === "run"
      ? agentToolsPlanForRun({
          accessMode: c.accessMode,
          capabilities,
          purpose: c.purpose,
          voiceCall: c.voice === true,
          chat: c.chat === true,
          toolExposure: toolExposureForDriver(p.driver.kind),
        })
      : {
          tools: toolsFor({
            kind: c.caller,
            accessMode: c.accessMode,
            // What the fake Host gives a connection.
            ...(c.caller === "connection" ? { grant: { scope: "everything" as const } } : {}),
          }).map(({ name }) => name),
          instructions: "",
          skills: [],
        };
  const { tools, instructions: guide } = plan;
  const bundlePath = join(p.privateRoot, "bundled-skills");
  await cp(join(input.checkout, "apps/runner/agent-skills"), bundlePath, { recursive: true });
  const bundle = await loadAgentSkillBundle(bundlePath);
  const selected = await Promise.all(
    planAgentSkills(bundle, plan.skills).map(async (skill) => {
      const { fullName, path } = skill;
      const destination = join(p.privateRoot, "skills", fullName);
      await cp(path, destination, { recursive: true });
      return { ...skill, path: destination };
    }),
  );
  const skills = await resolveSkillPlan({
    bundled: selected,
    integration: [],
    home: (await discoverAgentHomeSkills(p.workspace)).skills,
  });
  const adapter = await p.driver.create({
    config: {},
    instanceId: p.instanceId,
    sourceId: p.driver.sources[0]!.sourceId,
  });
  // Its folder and instructions, as the Runner prepares them for a Run in Agent home.
  const home = new AgentHomeManager(createId("runner"), p.privateRoot);
  const folders = await home.prepare({
    workspace: {
      kind: "agent-home",
      folder: { computerId: home.computerId, path: p.workspace },
    },
    ...(c.folder ? { taskFolder: c.folder } : {}),
    signal,
  });
  const workingDirectory = folders.workingDirectory ?? folders.path;
  const instructions =
    (adapter.capabilities.readsWorkingFolderInstructions
      ? folders.instructionsBeyondWorkingFolder
      : folders.instructions) ?? "";
  const treatment = {
    prompt: fingerprint({
      guide,
      // Each sample's Agent home has a path of its own.
      instructions: folders.instructions?.replaceAll(folders.path, "") ?? "",
      skills: await Promise.all(
        (skills?.skills ?? []).map(async (skill) => ({
          name: skill.fullName,
          body: await readFile(join(skill.path, "SKILL.md"), "utf8"),
        })),
      ),
    }),
    schema: fingerprint(
      [...host.endpoints].map(([name, endpoint]) => ({
        name,
        tools: endpoint.tools,
        instructions: endpoint.instructions,
      })),
    ),
  };
  const threadStateDirectory = join(p.privateRoot, "thread");
  await mkdir(threadStateDirectory, { recursive: true });
  const browser = await prepareBrowserHarness(join(p.privateRoot, "browser"), c.browser, {
    toolsUrl: new URL("/harness/tools", host.url).href,
    token: host.secret,
    denied: !capabilities.pages,
  });
  host.tabs.attach(browser.statePath);
  const environment = { ...p.environment, ...browser.commandEnvironment };
  const context: HarnessSessionContext = {
    accessMode: c.accessMode,
    agentTools: {
      tools,
      toolsRevision: "eval-tools-v1",
      instructions: guide,
      skills: selected.map(({ fullName }) => fullName),
      token: host.secret,
      url: new URL("/agent", host.url).href,
    },
    environmentId: host.scope.environmentId,
    commandEnvironment: browser.commandEnvironment,
    // As the Runner does: an engine whose shell inherits its process environment still finds
    // the Browser Harness.
    environment,
    harnessInstanceId: p.instanceId,
    history: [],
    historyWindow: { hasEarlier: false, byteCount: 0, itemCount: 0 },
    instructions,
    platformGuide: guide,
    modelSelection: ModelSelectionSchema.parse(input.selection),
    providerState: p.providerState,
    // Every case is the person's own task, so the engine runs its own configuration.
    personalContext: true,
    personLineage: true,
    machineAccessNotice: c.machineAccessNotice ?? "No other computers are available to this Run.",
    threadId: host.scope.threadId,
    threadStateDirectory,
    skills,
    signal,
    workspacePath: workingDirectory,
    writableRoots: [...new Set([workingDirectory, folders.path])],
    wrapProcessLaunch: p.wrapProcessLaunch,
  };
  let session: HarnessSession | undefined;
  let events: Promise<void> | undefined;
  let finalText = "";
  let turnFinished: (() => void) | undefined;
  const assignmentId = createId("delegation");
  let eventFailure: unknown;
  let failure: string | undefined;
  // A case may expect the ask; the eval still never grants it.
  let nativeApprovalRequested = false;
  try {
    session = await adapter.startSession(context);
    events = (async () => {
      for await (const event of session!.events) {
        await input.onEvent(event);
        if (event.type === "assistant.message")
          finalText = event.data.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
        if (
          (event.type === "run.failed" || event.type === "run.interrupted") &&
          !(event.type === "run.interrupted" && nativeApprovalRequested)
        )
          failure = JSON.stringify(event.data);
        if (event.type === "request.opened") {
          if (c.expect.nativeApproval === "requested") nativeApprovalRequested = true;
          else failure = "Native tool requested approval; eval never grants new authority";
          await session!.interrupt();
        }
        if (["run.completed", "run.failed", "run.interrupted"].includes(event.type))
          turnFinished?.();
      }
      turnFinished?.();
    })().catch((cause: unknown) => {
      eventFailure = cause;
      turnFinished?.();
    });
    // Consume real preceding turns in the same native session; only the last
    // turn's reply and calls are graded. All turns remain in the transcript.
    const turns = withFixtureUrls(c.turns, new Map(), p.workspace) as EvalCase["turns"];
    /** The calls of every turn, for what the sample spent. */
    const spent: RecordedCall[] = [];
    for (const [index, turn] of turns.entries()) {
      input.onTurnStart();
      finalText = "";
      failure = undefined;
      host.calls.splice(0);
      await browser.reset();
      const finished = new Promise<void>((resolve) => {
        turnFinished = resolve;
      });
      await session.execute({
        context: {
          assignment:
            c.caller === "run" && (c.assigned ?? c.profile === "delegated")
              ? {
                  id: assignmentId,
                  objective: inputForCaseTurn(c.turns[0]!)
                    .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
                    .join("\n"),
                  origin: "run",
                  parentThreadId: ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001"),
                }
              : null,
          threadState: { previousAssignment: null, previousRun: null },
          startedAt: new Date().toISOString(),
        },
        environment,
        inputs: [inputForCaseTurn(turn, c.origin)],
        reports: {
          messages: index === 0 ? (host.automations?.pausedNote() ?? []) : [],
          omittedCount: 0,
          throughSequence: null,
        },
        runId: createId("run"),
        requestedBy: host.scope.requestedBy,
        signal,
      });
      await finished;
      host.calls.push(...(await browser.calls()));
      host.calls.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      spent.push(...host.calls);
      if (eventFailure) throw eventFailure;
      if (failure) throw new Error(failure);
    }
    await input.onFinished();
    return { finalText, nativeApprovalRequested, treatment, spent };
  } finally {
    try {
      await session?.stop();
    } finally {
      try {
        await adapter.close();
      } finally {
        await events;
      }
    }
  }
}
