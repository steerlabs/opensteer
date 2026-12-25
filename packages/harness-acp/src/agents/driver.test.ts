import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  ModelSelectionSchema,
} from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { platformTarget, RegistryInstaller } from "./registry.js";
import type {
  HarnessInspectionContext,
  HarnessSessionContext,
  HarnessRunInput,
  HarnessEvent,
} from "@opensteer/harness";
import { HarnessSourceDescriptorSchema, HarnessModelDescriptorSchema } from "@opensteer/protocol";
import { AcpAgentDriver } from "./driver.js";
import { fxCatalog, fxLaunch } from "./fx.js";
import { KiroSession } from "./kiro.js";
import { agentHooks } from "./compatibility.js";
import { configureAgent, discoverModels } from "./models.js";
import { copilotSignIn } from "./sign-in.js";

let dir: string;
let home: string;
let inspection: HarnessInspectionContext;
let driver: AcpAgentDriver;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "acp-driver-"));
  home = join(dir, "private");
  await mkdir(home);
  inspection = {
    config: { agent: "my-agent" },
    sourceId: "acp-local",
    environment: { PATH: process.env.PATH ?? "" },
    workingDirectory: dir,
    signal: AbortSignal.timeout(30000),
    providerState: {
      kind: "isolated",
      providerHomeDirectory: home,
      privateStateRoot: dir,
      continuationKey: "my-store",
      store: { id: "my-store", directory: home },
    },
  };
  driver = new AcpAgentDriver({ kind: "acp", cache: dir, localDirectory: dir });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(providerId = "my-agent"): HarnessSessionContext {
  return {
    accessMode: "approval-required",
    agentTools: {
      tools: [],
      toolsRevision: "test",
      instructions: "test",
      skills: [],
      token: "mock",
      url: "https://host.test/mcp",
    },
    commandEnvironment: {},
    environment: inspection.environment,
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    personalContext: true,
    personLineage: true,
    machineAccessNotice: "No other computers.",
    platformGuide: "guide",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "other",
      options: { effort: "high" },
      providerId,
    }),
    providerState: inspection.providerState,
    signal: inspection.signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: dir,
    workspacePath: dir,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [dir],
  };
}
function turn(): HarnessRunInput {
  return {
    context: {
      assignment: null,
      threadState: { previousAssignment: null, previousRun: null },
      startedAt: new Date().toISOString(),
    },
    inputs: [
      {
        author: {
          displayName: "Person",
          kind: "human",
          principalId: "person:test",
          userId: createId("user"),
        },
        content: [{ type: "text", text: "reply" }],
        createdAt: new Date().toISOString(),
        kind: "input",
        messageId: createId("message"),
      },
    ],
    environment: inspection.environment,
    reports: { messages: [], omittedCount: 0, throughSequence: null },
    requestedBy: createId("user"),
    runId: createId("run"),
    signal: inspection.signal,
  };
}
async function sendFile(session: { execute(input: HarnessRunInput): Promise<unknown> }) {
  const input = turn();
  const file = {
    id: "att_test",
    kind: "file" as const,
    name: "notes.txt",
    mediaType: "text/plain",
    sizeBytes: 2,
    sha256: "0".repeat(64),
  };
  const path = join(dir, file.name);
  await writeFile(path, "ok");
  await session.execute({
    ...input,
    inputs: [
      {
        ...input.inputs[0]!,
        content: [
          {
            type: "artifact",
            artifactId: file.id,
            name: file.name,
            mediaType: file.mediaType,
          },
        ],
      },
    ],
    attachments: new Map([[file.id, { attachment: file, path }]]),
  });
  expect(await readFile(join(dir, "prompts.jsonl"), "utf8")).toContain(
    JSON.stringify(path).slice(1, -1),
  );
}
async function local(
  version: 1 | 2,
  signIn = false,
  loadSession = true,
  logout = false,
  images = false,
) {
  const file = join(dir, "test agent.mjs");
  await writeFile(
    join(dir, "my-agent.json"),
    JSON.stringify({
      executable: process.execPath,
      args: [file, "literal argument", "$HOME"],
      env: { AGENT_VERSION: String(version), SIGN_IN: String(signIn) },
    }),
  );
  await writeFile(
    file,
    `
import {createInterface} from "node:readline";
import {appendFileSync} from "node:fs";
const native=process.argv[2]==="acp";
if(process.argv[2]==="--version"){console.log("3.10.3");process.exit(0);}
const version=native?1:Number(process.env.AGENT_VERSION);
const signIn=process.env.SIGN_IN==="true";
let loginId,promptId,copilot,steerId;
const send=(v)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...v})+"\\n");
const sessionId="session-id";
const update=update=>send({method:"session/update",params:{sessionId,update}});
const option=(id,value,items)=>({[version===1?"id":"configId"]:id,name:id,type:"select",currentValue:value,options:items.map(x=>({value:x,name:x}))});
const configOptions=[option("model","first",["first","other"]),option("effortLevel","low",["low","high"])];
if(native)configOptions.push(option("mode","ask",["ask","auto","full-access"]));
createInterface({input:process.stdin}).on("line",line=>{
 const {method,id,params,result}=JSON.parse(line);
 if(id==="permission")return result?.outcome?.optionId==="once"
  ?update({sessionUpdate:"agent_message_chunk",messageId:"msg-approved",content:{type:"text",text:"approved"}})
  :send({id:promptId,error:{code:-32603,message:"unexpected permission response"}});
 if (id==="challenge") return result.action==="accept"?send({id:loginId,result:{}}):send({id:loginId,error:{code:-32000,message:"cancelled"}});
 const reply=result=>send({id,result});
 if(id===undefined) return;
 appendFileSync("requests.jsonl",JSON.stringify([method,params?.configId,params?.value,params?.mcpServers?.length,process.env.HOME,process.argv.slice(2)])+"\\n");
 if(method==="initialize"){
   appendFileSync("versions.jsonl",params.protocolVersion+"\\n");
   if(params.protocolVersion!==version) return send({id,error:{code:-32602,message:"unsupported version"}});
   const caps=params.clientCapabilities??params.capabilities;
   copilot=caps?._meta?.["github.com/copilot"];
   appendFileSync("capabilities.jsonl",JSON.stringify(caps?._meta??{})+"\\n");
   const authMethods=signIn||${logout}?["env_var","terminal","agent"].map(type=>({[version===1?"id":"methodId"]:type==="agent"?"sso":type,name:type==="agent"?"Sign in via browser":type,type,...(type==="terminal"?{command:"example"}:{})})):[];
   if(signIn)authMethods.unshift({[version===1?"id":"methodId"]:"api-key",type:"agent",name:"API Key",_meta:{"api-key":{provider:"openai"}}});
   return reply(version===1?{protocolVersion:1,agentCapabilities:{...(native?{_meta:{fx:{steering:true}}}:{}),promptCapabilities:{image:${images}},loadSession:${loadSession},...(${logout}?{auth:{logout:{}}}:{})},authMethods}:{protocolVersion:2,info:{name:"test",version:"1"},capabilities:${images ? "{session:{prompt:{image:{}}}}" : "{}"},authMethods});
 }
 if(signIn && method==="authenticate"){
    loginId=id;
    return send({method:"elicitation/create",id:"challenge",params:{mode:"url",message:"Sign in",requestId:id,elicitationId:"login",url:"https://login.example.test/authorize"}});
 }
 if(signIn && method==="session/new")return send({id,error:{code:-32000,message:"Authentication required"}});
 if(method==="session/new"){
   update({sessionUpdate:"available_commands_update",availableCommands:[{name:"compact",description:"Summarize"}]});
   return reply({sessionId,configOptions});
 }
 if(native && method==="session/set_config_option" && params.configId==="model"){
   configOptions[0].currentValue=params.value;
   setTimeout(()=>update({sessionUpdate:"config_option_update",configOptions}),25);
   return reply({configOptions:configOptions.filter(o=>o.id!=="effortLevel")});
 }
 if(["session/resume","session/load","session/set_config_option"].includes(method)) return reply({configOptions});
 if(method==="_session/steer"){
    if(typeof params.message!=="string"||!params.message.includes("adjust"))return reply({queued:false});
    update({sessionUpdate:"session_info_update",_meta:{kiro:{kind:"steering_injected",messageId:"followup"}}});
    reply({queued:true,messageId:"followup"});
    if(promptId){const p=promptId;promptId=undefined;setTimeout(()=>send({id:p,result:{stopReason:"end_turn"}}),10);}
    return;
 }
 if(method==="session/prompt"){
    if(native&&params._meta?.fx?.steer===true){
      appendFileSync("steer.jsonl",JSON.stringify(params)+"\\n");
      steerId=id;
      if(promptId){const p=promptId;promptId=undefined;send({id:p,result:{stopReason:"cancelled"}});}
      setTimeout(()=>send({id:steerId,result:{stopReason:"end_turn"}}),10);
      return;
    }
    appendFileSync("prompts.jsonl",JSON.stringify(params)+"\\n");
    if(JSON.stringify(params.prompt).includes("without credit")){
      update({sessionUpdate:"agent_message_chunk",messageId:"msg-1",content:{type:"text",text:"5 MCP tools didn't fit.\\n\\nAPI request failed · HTTP 402 · insufficient_funds: Add credit."}});
      return reply({stopReason:"end_turn"});
    }
    if(version===2)update({sessionUpdate:"state_update",state:"running"});
    if(copilot){
      send({method:"_github.com/copilot/sessionEvent",params:{sessionId,type:"assistant.message_delta",data:{parentToolCallId:"child",deltaContent:"child-only"}}});
      update({sessionUpdate:"agent_message_chunk",messageId:"child-msg",content:{type:"text",text:"child-only"}});
    }
    update({sessionUpdate:"agent_message_chunk",messageId:"msg-1",content:{type:"text",text:"hello"}});
    if(native){
      promptId=id;
      return send({method:"session/request_permission",id:"permission",params:{sessionId,toolCall:{toolCallId:"call",title:"Read notes"},options:[{optionId:"once",kind:"allow_once",name:"Allow"},{optionId:"always",kind:"allow_always",name:"Always"},{optionId:"no",kind:"reject_once",name:"Deny"}]}});
    }
    if(version===2)update({sessionUpdate:"state_update",state:"idle",stopReason:"end_turn"});
    return reply(version===1?{stopReason:"end_turn"}:{messageId:"user-1"});
 }
 reply({});
});
`,
  );
}

describe.skipIf(process.platform === "win32")("installed ACP agents", () => {
  async function inspect(kind: "kiro" | "fx", version: string) {
    const executable = join(dir, "installed.mjs");
    await writeFile(
      executable,
      `#!/usr/bin/env node
import {createInterface} from "node:readline";
import {appendFileSync} from "node:fs";
const log=line=>appendFileSync("cli.log",line+"\\n");
log(process.argv.slice(2).join(" "));
const send=data=>console.log(JSON.stringify(data));
switch(process.argv[2]){
 case "--version":console.log("${kind} ${version}");break;
 case "whoami":send({accountType:"BuilderId"});break;
 case "chat":send({default_model:"auto",models:[{model_id:"claude-opus-5.5",model_name:"Opus"},{model_id:"custom"}]});break;
 case "acp":
 createInterface({input:process.stdin}).on("line",line=>{
    const {method,id}=JSON.parse(line);
    log(method);
    if(method==="initialize")send({jsonrpc:"2.0",id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}});
    else if(method==="_kiro/config/template")send({jsonrpc:"2.0",id,result:{configOptions:[{id:"mode",type:"select",currentValue:"default",options:[{name:"Default",value:"default"},{name:"Plan",value:"plan"}]}]}});
    else send({jsonrpc:"2.0",id,error:{code:-32601,message:"unexpected"}});
 });break;
 default:process.exitCode=2;
}
`,
      { mode: 0o700 },
    );
    return new AcpAgentDriver({ kind, executable }).inspect({
      ...inspection,
      config: {},
      sourceId: kind,
      providerState: {
        ...inspection.providerState,
        kind: "ambient",
        providerHomeDirectory: undefined,
        continuationKey: kind,
      },
    });
  }
  it.each([
    ["kiro", "2.26.0", "2.27.0"],
    ["fx", "0.0.12", "0.0.13"],
  ] as const)(
    "refuses outdated %s before any account operation",
    async (kind, version, minimum) => {
      const result = await inspect(kind, version);
      expect(result).toMatchObject({
        status: "unavailable",
        detail: expect.stringContaining(minimum),
      });
      expect(await readFile(join(dir, "cli.log"), "utf8")).toBe("--version\n");
    },
  );
  it.each([true, false])(
    "advertises fx full access only when confirmed by fx status (%s)",
    async (full) => {
      const executable = join(dir, "fx.mjs");
      await writeFile(
        executable,
        `#!/usr/bin/env node
console.log(JSON.stringify({modes:process.env.FX_HOME && ${full}?[{id:"full-access"}]:[]}));
`,
        { mode: 0o700 },
      );
      const agent = new AcpAgentDriver({ kind: "fx", executable });
      const registry = new HarnessRegistry();
      registry.registerDriver(agent);
      try {
        expect(registry.environmentVariables(agent.kind)).toContain("FX_HOME");
        const modes = await registry.advertisedAccessModes(
          agent.kind,
          async () => ({ ...inspection.environment, FX_HOME: dir }),
          inspection.signal,
        );
        expect(modes.includes("full-access")).toBe(full);
      } finally {
        await registry.close();
      }
    },
  );
  it.each(["process.exit(1)", 'console.log("not json")', 'console.log("{}")'])(
    "treats a failed fx status as a retryable probe failure (%s)",
    async (status) => {
      const executable = join(dir, "fx.mjs");
      await writeFile(executable, `#!/usr/bin/env node\n${status}\n`, { mode: 0o700 });
      const agent = new AcpAgentDriver({ kind: "fx", executable });
      await expect(
        agent.probeAccessModes!(inspection.environment, inspection.signal),
      ).rejects.toThrow();
    },
  );
  it.each(["kiro", "fx"] as const)(
    "delivers files, requests approval and resumes via the %s launch path",
    async (kind) => {
      await local(1);
      const executable = join(dir, kind + ".mjs");
      await writeFile(
        executable,
        "#!/usr/bin/env node\n" + (await readFile(join(dir, "test agent.mjs"), "utf8")),
        { mode: 0o755 },
      );
      const agent = new AcpAgentDriver({ kind, executable });
      const run = context();
      const sessionContext = {
        ...run,
        providerState: {
          ...run.providerState,
          kind: "ambient" as const,
          providerHomeDirectory: undefined,
        },
        modelSelection: ModelSelectionSchema.parse({
          modelId: kind === "fx" ? "gateway/other" : "other",
          nativeModelId: "other",
          providerId: kind,
          options: kind === "fx" ? {} : { effort: "high" },
        }),
      };
      const adapter = await agent.create({
        config: {},
        sourceId: kind,
        instanceId: run.harnessInstanceId,
      });
      try {
        expect(adapter).not.toHaveProperty("workerLaunch");
        expect(adapter).not.toHaveProperty("workerEngine");
        const session = await adapter.startSession(sessionContext);
        const events: HarnessEvent[] = [];
        let steered = false;
        const observe = (async () => {
          for await (const event of session.events) {
            events.push(event);
            if (event.type === "request.opened") {
              // Steering is disallowed while an approval request is pending.
              await expect(
                session.steer!({
                  input: { ...turn().inputs[0]!, content: [{ type: "text", text: "blocked" }] },
                }),
              ).rejects.toMatchObject({ code: "conflict" });
              await session.resolveRequest(event.data.request.id, {
                kind: "choice",
                optionId: "once",
              });
            } else if (
              !steered &&
              event.type === "assistant.delta" &&
              event.data.text === "approved"
            ) {
              steered = true;
              await session.steer!({
                input: { ...turn().inputs[0]!, content: [{ type: "text", text: "adjust" }] },
              });
            }
          }
        })();
        try {
          await sendFile(session);
        } finally {
          await session.stop();
        }
        await observe;
        expect(events.map((e) => e.type)).toEqual(
          expect.arrayContaining(["request.opened", "run.completed"]),
        );
        const resumed = await adapter.resumeSession("session-id", sessionContext);
        const refused: HarnessEvent[] = [];
        const observeRefused = (async () => {
          for await (const event of resumed.events) refused.push(event);
        })();
        if (kind === "fx")
          await resumed.execute({
            ...turn(),
            inputs: [
              { ...turn().inputs[0]!, content: [{ type: "text", text: "Answer without credit" }] },
            ],
          });
        await resumed.stop();
        await observeRefused;
        // A model request nobody paid for is no answer, though fx writes it as one.
        if (kind === "fx") {
          expect(refused.map(({ type }) => type)).not.toContain("run.completed");
          expect(refused).toContainEqual(
            expect.objectContaining({
              type: "run.failed",
              data: expect.objectContaining({
                code: harnessUsageLimitFailureCode,
                message: expect.stringContaining("insufficient_funds"),
              }),
            }),
          );
        }
        const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
        expect(requests).toContain("session/load");
        if (kind === "kiro") expect(requests).toContain("_session/steer");
        else expect(await readFile(join(dir, "steer.jsonl"), "utf8")).toContain("adjust");
        expect(requests).toContain(kind === "fx" ? '"mode","ask"' : '"autopilot","off"');
        if (kind === "kiro") expect(requests).toContain('"effortLevel","high"');
      } finally {
        await adapter.close();
      }
    },
  );
  it("reads Kiro agent and per-model effort options without opening a session", async () => {
    const result = await inspect("kiro", "3.10.3");
    if (result.status !== "ready") throw new Error(JSON.stringify(result));
    const options = (id: string) =>
      result.models.find((m) => m.nativeModelId === id)?.options.map((o) => o.id);
    expect(options("claude-opus-5.5")).toEqual(["agent-mode", "effort"]);
    expect(options("custom")).toEqual(["agent-mode"]);
    expect(result.models.every((model) => model.acceptsImages)).toBe(true);
    for (const descriptor of result.models) HarnessModelDescriptorSchema.parse(descriptor);
    const log = await readFile(join(dir, "cli.log"), "utf8");
    expect(log).toContain("_kiro/config/template");
    expect(log).not.toContain("session/new");
  });
});

describe("registered ACP agents", () => {
  it.skipIf(process.platform === "win32").each([
    ["my-agent", 2],
    ["github-copilot-cli", 1],
    ["github-copilot-cli", 2],
  ] as const)(
    "installs %s on selection and sends the right ACP v%i capabilities through the Runner registry",
    async (id, version) => {
      await local(version);
      const runtime = join(dir, "runtime.mjs");
      const program =
        `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(runtime).href)};\n` +
        (await readFile(join(dir, "test agent.mjs"), "utf8"));
      const target = {
        archive: "https://agent.example.test/agent",
        cmd: "./lib/agent.mjs",
        env: { AGENT_VERSION: String(version) },
      };
      const binary = Object.fromEntries(
        [false, true].map((musl) => [platformTarget(process.platform, process.arch, musl), target]),
      );
      const requests: string[] = [];
      const agent = new AcpAgentDriver({
        kind: "acp",
        cache: dir,
        request: async (url) => {
          const address = url instanceof Request ? url.url : url.toString();
          requests.push(address);
          if (address === target.archive) {
            await writeFile(runtime, "export {};");
            return new Response(program);
          }
          return Response.json({
            agents: [{ name: "Fixture", id, version: "1.0.0", distribution: { binary } }],
          });
        },
      });
      const registry = new HarnessRegistry();
      const run = context(id);
      const definition = {
        config: { agent: id },
        driverKind: agent.kind,
        id: run.harnessInstanceId,
        name: "Fixture",
        runtimeRevision: 1,
        sourceId: "acp-registry",
        stateKind: "isolated",
      } as const;
      const inspect = () =>
        registry.inspectDefinition(
          definition,
          inspection.environment,
          inspection.providerState,
          dir,
          inspection.signal,
        );
      try {
        registry.registerDriver(agent);
        registry.configureInstance(definition);
        const prepared = Promise.withResolvers<void>();
        registry.subscribePreparations((id) => {
          if (id === definition.id) prepared.resolve();
        });
        expect(requests).toEqual([]);
        expect(await inspect()).toMatchObject({ status: "preparing" });
        await prepared.promise;
        const ready = await inspect();
        expect(ready).toMatchObject({ status: "ready" });
        if (id === "github-copilot-cli")
          expect(ready).toMatchObject({
            setupMethods: [{ kind: "device-code", methodId: "github-device" }],
          });
        expect(ready).not.toHaveProperty("workerEligibility");
        const adapter = await registry.adapter(definition.id);
        expect(adapter).not.toHaveProperty("workerLaunch");
        expect(adapter).not.toHaveProperty("workerEngine");
        const session = await adapter.startSession(run);
        const events: HarnessEvent[] = [];
        const observe = (async () => {
          for await (const event of session.events) events.push(event);
        })();
        try {
          await session.execute(turn());
        } finally {
          await session.stop();
        }
        await observe;
        expect(events.some((e) => e.type === "run.completed")).toBe(true);
        const capabilities = (await readFile(join(dir, "capabilities.jsonl"), "utf8"))
          .trim()
          .split("\n");
        const metadata = JSON.parse(capabilities.at(-1)!);
        const versions = (await readFile(join(dir, "versions.jsonl"), "utf8")).trim().split("\n");
        if (id === "github-copilot-cli") {
          expect(versions[0]).toBe("1");
          if (version === 1) expect(new Set(versions)).toEqual(new Set(["1"]));
          const replies = events.filter((e) => e.type === "assistant.message");
          expect(replies.map((e) => e.data.content)).toEqual([[{ type: "text", text: "hello" }]]);
          expect(metadata).toMatchObject({
            "github.com/copilot": {
              events: expect.arrayContaining([
                "subagent.started",
                "assistant.message_delta",
                "subagent.completed",
              ]),
            },
          });
        } else {
          expect(versions[0]).toBe("2");
          expect(metadata["github.com/copilot"]).toBeUndefined();
        }
        expect(requests).toEqual([
          expect.stringContaining("/registry/v1/latest/registry.json"),
          target.archive,
        ]);
        if (id === "my-agent") {
          const installer = new RegistryInstaller(dir);
          const { executable } = await installer.command(id);
          for (const file of [executable, runtime]) {
            await rm(file);
            expect(await installer.readiness(id)).toBe(file === runtime);
            const repaired = Promise.withResolvers<void>();
            const unsubscribe = registry.subscribePreparations((instanceId) => {
              if (instanceId === definition.id) repaired.resolve();
            });
            expect(await inspect()).toMatchObject({ status: "preparing" });
            await repaired.promise;
            unsubscribe();
            expect(await inspect()).toMatchObject({ status: "ready" });
          }
          expect(requests).toHaveLength(6);
        }
      } finally {
        await registry.close();
      }
    },
  );
  it.each([1, 2] as const)(
    "respects the negotiated ACP v%i image capability and sends verified native blocks",
    async (version) => {
      await local(version, false, true, false, true);
      const result = await driver.inspect(inspection);
      if (result.status !== "ready") throw new Error("Test agent did not start");
      expect(result.models.every((m) => m.acceptsImages)).toBe(true);
      const run = context();
      const adapter = await driver.create({
        config: inspection.config,
        sourceId: inspection.sourceId,
        instanceId: run.harnessInstanceId,
      });
      try {
        const session = await adapter.startSession(run);
        const input = turn();
        const data =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const bytes = Buffer.from(data, "base64");
        const image = {
          id: "att_image",
          kind: "image" as const,
          name: "one.png",
          mediaType: "image/png",
          sizeBytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
        const path = join(dir, image.name);
        await writeFile(path, bytes);
        const message = {
          ...input,
          inputs: [
            {
              ...input.inputs[0]!,
              content: [
                {
                  type: "artifact" as const,
                  artifactId: image.id,
                  name: image.name,
                  mediaType: image.mediaType,
                },
              ],
            },
          ],
          attachments: new Map([[image.id, { attachment: image, path }]]),
        };
        await session.execute(message);
        await session.stop();
        const prompt = JSON.parse((await readFile(join(dir, "prompts.jsonl"), "utf8")).trim());
        expect(prompt.prompt).toContainEqual({ type: "image", mimeType: "image/png", data });
        await local(version);
        const changed = await adapter.startSession(context());
        const events: HarnessEvent[] = [];
        const read = (async () => {
          for await (const event of changed.events) events.push(event);
        })();
        await changed.execute({ ...message, runId: createId("run") }).catch(() => undefined);
        await changed.stop();
        await read;
        expect(events).toContainEqual(expect.objectContaining({ type: "run.failed" }));
        expect(
          (await readFile(join(dir, "prompts.jsonl"), "utf8")).trim().split("\n"),
        ).toHaveLength(1);
      } finally {
        await adapter.close();
      }
    },
  );

  it.each([1, 2] as const)(
    "probes, configures, runs and resumes a supervised ACP v%i process",
    async (version) => {
      await local(version);
      const result = await driver.inspect(inspection);
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      expect(result).not.toHaveProperty("workerEligibility");
      expect(result.commands).toEqual([
        { name: "compact", description: "Summarize", kind: "command" },
      ]);
      expect(result.models.map((m) => HarnessModelDescriptorSchema.parse(m).modelId)).toEqual([
        "first",
        "other",
      ]);
      expect(result.models[0]?.options[0]?.id).toBe("effort");
      expect(result.models[0]?.acceptsImages).toBe(false);
      const run = context();
      const adapter = await driver.create({
        config: inspection.config,
        sourceId: inspection.sourceId,
        instanceId: run.harnessInstanceId,
      });
      try {
        expect(adapter).not.toHaveProperty("workerLaunch");
        expect(adapter).not.toHaveProperty("workerEngine");
        const session = await adapter.startSession(run);
        const events: HarnessEvent[] = [];
        const observe = (async () => {
          for await (const event of session.events) events.push(event);
        })();
        await sendFile(session);
        await session.stop();
        await observe;
        expect(events).toContainEqual(expect.objectContaining({ type: "run.completed" }));
        expect(events.find((e) => e.type === "assistant.message")?.data.content).toEqual([
          { text: "hello", type: "text" },
        ]);
        const resumed = await adapter.resumeSession("session-id", run);
        await resumed.stop();
        const lines = (await readFile(join(dir, "requests.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as unknown[]);
        expect(lines.every((l) => l[4] === home)).toBe(true);
        expect(lines[0]?.[5]).toEqual(["literal argument", "$HOME"]);
        expect(lines.filter((l) => l[0] === "session/new").map((l) => l[3])).toEqual([0, 1]);
        expect(
          lines.filter((l) => l[0] === "session/set_config_option").map((l) => l.slice(1, 3)),
        ).toEqual([
          ["model", "other"],
          ["effortLevel", "high"],
          ["model", "other"],
          ["effortLevel", "high"],
        ]);
        expect(lines.map((l) => l[0])).toContain(version === 1 ? "session/load" : "session/resume");
      } finally {
        await adapter.close();
      }
    },
  );
  it("renegotiates an updated local command once before starting or resuming a session", async () => {
    await local(1);
    expect((await driver.inspect(inspection)).status).toBe("ready");
    const run = context();
    const adapter = await driver.create({
      instanceId: run.harnessInstanceId,
      sourceId: inspection.sourceId,
      config: inspection.config,
    });
    try {
      await local(2);
      const session = await adapter.startSession(run);
      await session.stop();
      await local(1);
      const resumed = await adapter.resumeSession("session-id", run);
      await resumed.stop();
      const logs = await readFile(join(dir, "requests.jsonl"), "utf8");
      expect(logs.match(/"session\/new"/gu)).toHaveLength(2); // Inspection and start.
      expect(logs.match(/"session\/(?:resume|load)"/gu)).toHaveLength(1);
      expect(await readFile(join(dir, "versions.jsonl"), "utf8")).toBe("2\n1\n1\n2\n2\n1\n");
    } finally {
      await adapter.close();
    }
  });
  it("checks current capabilities before reopening a session and requests portable recovery when unsupported", async () => {
    await local(1);
    expect((await driver.inspect(inspection)).status).toBe("ready");
    await local(1, false, false);
    const run = context();
    const adapter = await driver.create({
      instanceId: run.harnessInstanceId,
      sourceId: inspection.sourceId,
      config: inspection.config,
    });
    try {
      await expect(adapter.resumeSession("older-session", run)).rejects.toMatchObject({
        code: harnessSessionBrokenFailureCode,
        retryable: true,
      });
      const logs = await readFile(join(dir, "requests.jsonl"), "utf8");
      expect(logs).not.toMatch(/session\/(?:resume|load)/u);
      expect(await readFile(join(dir, "versions.jsonl"), "utf8")).toBe("2\n1\n1\n");
    } finally {
      await adapter.close();
    }
  });
  it("treats a registered command named fx as generic ACP on cold start", async () => {
    await local(2);
    await writeFile(join(dir, "fx.json"), await readFile(join(dir, "my-agent.json")));
    const run = context();
    const adapter = await driver.create({
      instanceId: run.harnessInstanceId,
      sourceId: inspection.sourceId,
      config: { agent: "fx" },
    });
    try {
      const session = await adapter.startSession(run);
      await session.stop();
      const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
      expect(requests).toContain('"session/set_config_option","model","other"');
      expect(requests).not.toContain('"mode","ask"');
    } finally {
      await adapter.close();
    }
  });
  it("deduplicates canonical models while selecting the agent's active native ID", () => {
    const models = discoverModels(
      {
        metadata: {},
        sessionId: "session",
        configOptions: [],
        legacyModels: {
          currentModelId: "openai/gpt-example",
          availableModels: [
            { modelId: "gpt-example", name: "Duplicate" },
            { modelId: "openai/gpt-example", name: "Active" },
            { modelId: "other", name: "Other" },
          ],
        },
      },
      "github-copilot-cli",
    );
    expect(models.map((model) => HarnessModelDescriptorSchema.parse(model))).toMatchObject([
      {
        modelId: "gpt-example",
        providerId: "openai",
        nativeModelId: "openai/gpt-example",
        isDefault: true,
      },
      { modelId: "other", providerId: "github-copilot-cli", isDefault: false },
    ]);
  });
  it.each([1, 2] as const)("only offers interactive sign-in for ACP v%i", async (version) => {
    await local(version, true);
    expect(await driver.inspect(inspection)).toMatchObject({
      status: "authentication-required",
      setupMethods: [{ kind: "browser-code", label: "Sign in via browser" }],
    });
  });
  it.each([1, 2] as const)(
    "uses advertised ACP v%i sign-out without creating an extra session",
    async (version) => {
      await local(version, false, true, true);
      expect(await driver.inspect(inspection)).toMatchObject({
        status: "ready",
        setupMethods: [{ kind: "browser-code", label: "Sign in via browser" }],
        connections: [{ logoutSupported: true }],
      });
      await driver.logout(inspection);
      const log = await readFile(join(dir, "requests.jsonl"), "utf8");
      expect(log).toContain(version === 1 ? '"logout"' : '"auth/logout"');
      expect(log.match(/session\/new/gu)).toHaveLength(1);
    },
  );
  it("refuses a sign-out no longer offered by an agent", async () => {
    await local(1);
    await expect(driver.logout(inspection)).rejects.toThrow(/does not support/);
  });
  it.each(["done", "cancel"])(
    "forwards browser login only during authentication and handles %s",
    async (answer) => {
      await local(1, true);
      const result = await driver.inspect(inspection);
      if (result.status !== "authentication-required") throw new Error("Expected a sign-in");
      const method = result.setupMethods?.[0];
      if (method?.kind !== "browser-code") throw new Error("Expected browser login");
      const auth = await driver.authenticate(inspection, { methodId: method.methodId });
      if (auth.status !== "pending") throw new Error("Expected a URL challenge");
      expect(auth.challenge).toMatchObject({
        kind: "browser-code",
        authorizationUrl: "https://login.example.test/authorize",
      });
      if (answer === "cancel") await auth.cancel();
      else await auth.submit?.("Done");
      expect((await auth.result).status).toBe(answer === "cancel" ? "failed" : "ready");
    },
  );
  it("rejects executable overrides from host configs and keeps secrets in private provider storage", async () => {
    expect(driver.configSchema.safeParse({ agent: "../other" }).success).toBe(false);
    expect(driver.configSchema.safeParse({ agent: "test", executable: "node" }).success).toBe(
      false,
    );
    expect(driver.configSchema.safeParse({ agent: "test", keyVariable: "PATH" }).success).toBe(
      false,
    );
    for (const source of driver.sources) HarnessSourceDescriptorSchema.parse(source);
    const account = {
      ...inspection,
      config: { agent: "my-agent", keyVariable: "EXAMPLE_API_KEY" },
    };
    expect(await driver.inspect(account)).toMatchObject({
      status: "authentication-required",
      setupMethods: [{ kind: "secret-input" }],
    });
    const auth = await driver.authenticate(account, { methodId: "api-key" });
    expect(auth.status).toBe("pending");
    if (auth.status !== "pending") return;
    await auth.submit?.("test-input");
    await expect(auth.result).resolves.toEqual({ status: "ready" });
    await local(1);
    expect(await driver.inspect(account)).toMatchObject({
      status: "ready",
      setupMethods: [{ kind: "secret-input", methodId: "api-key" }],
      connections: [{ authKind: "api-key" }],
    });
    await driver.logout(account);
    expect(await driver.inspect(account)).toMatchObject({ status: "authentication-required" });
  });
  it.skipIf(process.platform === "win32")(
    "interprets GitHub device challenges without passing CLI output through to the client",
    async () => {
      const script = join(dir, "mock.cjs");
      await writeFile(
        script,
        `#!/usr/bin/env node
process.stderr.write("https://github.com/login/device");
setTimeout(()=>console.log("ABCD-1234"),50);
setTimeout(()=>{},10000);
`,
        { mode: 0o755 },
      );
      const auth = await copilotSignIn(
        { executable: script, args: [], cwd: dir, environment: inspection.environment },
        inspection.signal,
      );
      expect(auth).toMatchObject({
        status: "pending",
        challenge: { kind: "device-code", userCode: "ABCD-1234" },
      });
      if (auth.status !== "pending") return;
      await auth.cancel();
      await expect(auth.result).resolves.toMatchObject({ status: "failed" });
    },
  );
  it("offers only authenticated fx backends as models while exposing signed-out sub-providers and auto/speed options", async () => {
    const profile = join(dir, ".fx");
    await mkdir(profile);
    await writeFile(join(profile, "settings.json"), JSON.stringify({ providers: { local: {} } }));
    const launch = { executable: "fx", args: ["acp"], cwd: dir, environment: { HOME: dir } };
    const result = await fxCatalog(launch, inspection.signal, async (options, args) => {
      const provider = options.environment.FX_PROVIDER;
      if (args[0] === "status") {
        return {
          auth: provider === "local" || provider === "google" ? "signed-in" : "missing",
          effort: "auto",
        };
      }
      return {
        ids: ["a/b", "a/b"],
        models: [{ id: "a/b", name: "Model", efforts: ["low", "high"], fast: true }],
      };
    });
    expect(result.authenticated).toBe(true);
    expect(result.models.map((m) => HarnessModelDescriptorSchema.parse(m).modelId)).toEqual([
      "google/a/b",
      "local/a/b",
    ]);
    expect(result.models.map((m) => m.displayName)).toEqual(["Model", "Model"]);
    expect(result.models.map((m) => m.subProviderId)).toEqual(["google", "local"]);
    expect(result.models.map((m) => m.isDefault)).toEqual([true, false]);
    expect(result.defaultAlias).toEqual({
      label: "Default (Model)",
      modelId: "google/a/b",
      providerId: "fx",
    });
    expect(result.subProviders).toEqual(
      expect.arrayContaining([
        { id: "google", label: "Google" },
        { id: "local", label: "Local" },
        expect.objectContaining({
          id: "gateway",
          label: "Vercel AI Gateway",
          unavailableReason: expect.stringContaining("fx login"),
        }),
      ]),
    );
    expect(result.models[0]?.options).toMatchObject([
      {
        defaultValue: "auto",
        id: "effort",
        values: [
          { label: "Auto", value: "auto" },
          { label: "Low", value: "low" },
          { label: "High", value: "high" },
        ],
      },
      {
        defaultValue: "standard",
        id: "speed",
        values: [
          { label: "Standard", value: "standard" },
          { label: "Fast", value: "fast" },
        ],
      },
    ]);
    const selected = ModelSelectionSchema.parse({
      providerId: "fx",
      modelId: "local/a/b",
      nativeModelId: "a/b",
      options: {},
    });
    expect(fxLaunch(launch, selected).environment).toMatchObject({
      FX_PROVIDER: "local",
      FX_MODEL: "a/b",
    });
  });
  it("reports fx CLI probe errors as transient errors instead of sign-out, omits unadvertised effort, strips gateway prefixes, and skips >120-char aliases", async () => {
    const launch = { executable: "fx", args: ["acp"], cwd: dir, environment: { HOME: dir } };
    const failed = await fxCatalog(launch, inspection.signal, async () => ({
      ok: false,
      kind: "command-failed",
      code: 1,
      detail: "connection reset",
    }));
    expect(failed.authenticated).toBe(false);
    expect(failed.probeError).toContain("connection reset");

    const longNativeId = `provider/${"x".repeat(125)}`;
    const parsed = await fxCatalog(launch, inspection.signal, async (options, args) => {
      const provider = options.environment.FX_PROVIDER;
      if (args[0] === "status") {
        if (provider === "grok") {
          return { ok: false, kind: "command-failed", code: 1, detail: "unknown provider: grok" };
        }
        return {
          ok: true,
          value: { auth: !provider || provider === "gateway" ? "signed-in" : "missing" },
        };
      }
      return {
        ok: true,
        value: {
          ids: [longNativeId],
          models: [{ id: longNativeId, name: "gateway · Claude Opus 4.7" }],
        },
      };
    });
    expect(parsed.probeError).toBeUndefined();
    expect(parsed.authenticated).toBe(true);
    expect(parsed.subProviders.some((sp) => sp.id === "grok")).toBe(false);
    const model = HarnessModelDescriptorSchema.parse(parsed.models[0]);
    expect(model.displayName).toBe("Claude Opus 4.7");
    expect(model.options).toEqual([]);
    expect(model.aliases).toBeUndefined();
  });
  it("configures fx speed options (fast, ultrafast, and resetting resumed fast sessions to standard)", async () => {
    const calls: unknown[] = [];
    const snapshot = {
      sessionId: "s",
      metadata: {},
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          type: "select" as const,
          currentValue: "ask",
          options: [{ value: "ask", label: "Ask" }],
        },
        {
          id: "effort",
          name: "Reasoning effort",
          type: "select" as const,
          currentValue: "auto",
          options: [
            { value: "auto", label: "Auto" },
            { value: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          name: "Speed",
          type: "select" as const,
          currentValue: "standard",
          options: [
            { value: "standard", label: "Standard" },
            { value: "fast", label: "Fast" },
            { value: "ultrafast", label: "Ultra Fast" },
          ],
        },
      ],
    };
    let liveOptions = snapshot.configOptions;
    const client = {
      setConfigOption: async (_sessionId: string, option: { id: string; value: unknown }) => {
        calls.push([option.id, option.value]);
        return liveOptions;
      },
      setModel: async () => undefined,
      setMode: async () => undefined,
    } as unknown as Parameters<typeof configureAgent>[1];
    const run = context();
    const fastRun: HarnessSessionContext = {
      ...run,
      accessMode: "approval-required",
      modelSelection: ModelSelectionSchema.parse({
        providerId: "fx",
        modelId: "gateway/claude-opus-4-7",
        nativeModelId: "claude-opus-4-7",
        options: { effort: "auto", speed: "fast" },
      }),
    };
    await configureAgent("fx", client, snapshot, fastRun, run.signal);
    expect(calls).toContainEqual(["speed", "fast"]);

    // When resuming a previously Fast session with default Standard (omitted from options),
    // configureAgent explicitly writes "standard" so the prior Fast override does not stick.
    calls.length = 0;
    liveOptions = snapshot.configOptions.map((o) =>
      o.id === "speed" ? { ...o, currentValue: "fast" } : o,
    );
    const resumedFastSnapshot = { ...snapshot, configOptions: liveOptions };
    const resetRun: HarnessSessionContext = {
      ...run,
      accessMode: "approval-required",
      modelSelection: ModelSelectionSchema.parse({
        providerId: "fx",
        modelId: "gateway/claude-opus-4-7",
        nativeModelId: "claude-opus-4-7",
        options: {},
      }),
    };
    await configureAgent("fx", client, resumedFastSnapshot, resetRun, run.signal);
    expect(calls).toContainEqual(["speed", "standard"]);
  });
  it("honors fx permission overrides and Kiro agent selection before applying model and effort", async () => {
    const calls: unknown[] = [];
    const snapshot = {
      sessionId: "s",
      metadata: {},
      configOptions: ["mode", "model", "effortLevel"].map((id) => ({
        id,
        name: id,
        currentValue: "ask",
        type: "select" as const,
        options: ["ask", "plan", "other", "high"].map((value) => ({ value, label: value })),
      })),
    };
    const client = {
      setConfigOption: async (_session: string, o: { id: string; value: unknown }) => {
        calls.push([o.id, o.value]);
        return snapshot.configOptions;
      },
    } as unknown as Parameters<typeof configureAgent>[1];
    const run = context();
    await expect(
      configureAgent("fx", client, snapshot, { ...run, accessMode: "full-access" }, run.signal),
    ).rejects.toThrow("does not offer full-access");
    expect(calls).toHaveLength(0);
    await configureAgent("fx", client, snapshot, run, run.signal);
    expect(calls).toEqual([
      ["mode", "ask"],
      ["model", "other"],
      ["effortLevel", "high"],
    ]);
    calls.length = 0;
    await configureAgent(
      "kiro",
      client,
      snapshot,
      {
        ...run,
        modelSelection: {
          ...run.modelSelection,
          options: { "agent-mode": "plan", effort: "high" },
        },
      },
      run.signal,
    );
    expect(calls).toEqual([
      ["mode", "plan"],
      ["autopilot", "off"],
      ["model", "other"],
      ["effortLevel", "high"],
    ]);
    expect(discoverModels({ ...snapshot, configOptions: [] }, "fx")[0]?.modelId).toBe("default");
  });
  it("says when an approval lasts, in the native words", () => {
    expect(
      agentHooks("generic").permissionChoices({
        toolCall: { id: "cmd" },
        options: [
          { id: "1", label: "Yes", kind: "allow_always" },
          { id: "2", label: "No", kind: "reject_once" },
          { id: "3", label: "Allow for this session", kind: "allow_always" },
        ],
      }),
    ).toMatchObject([
      { optionId: "1", label: "Always: Yes" },
      { optionId: "2" },
      { optionId: "3", label: "Allow for this session", hint: "allow-for-run" },
    ]);
  });
  it.each(["select", "boolean"] as const)(
    "reserves Copilot's %s allow_all setting for thread access",
    async (type) => {
      const run = context();
      const id = "github-copilot-cli";
      const snapshot = {
        sessionId: "s",
        metadata: {},
        configOptions: [
          {
            id: "allow_all",
            name: "Allow all",
            type,
            currentValue: type === "boolean" ? true : "on",
            options: ["on", "off"].map((value) => ({ value, label: value })),
          },
        ],
      };
      expect(discoverModels(snapshot, id, [], id)[0]?.options).toEqual([]);
      const calls: unknown[] = [];
      const client = {
        setConfigOption: async (_session: string, option: { id: string; value: unknown }) => {
          calls.push([option.id, option.value]);
          return [];
        },
      } as unknown as Parameters<typeof configureAgent>[1];
      const modelSelection = ModelSelectionSchema.parse({
        providerId: id,
        modelId: "default",
        options: {},
      });
      for (const accessMode of ["approval-required", "full-access"] as const)
        await configureAgent(
          id,
          client,
          snapshot,
          { ...run, accessMode, modelSelection },
          run.signal,
        );
      expect(calls).toEqual([
        ["allow_all", type === "boolean" ? false : "off"],
        ["allow_all", type === "boolean" ? true : "on"],
      ]);
      await expect(
        configureAgent(
          id,
          client,
          snapshot,
          {
            ...run,
            modelSelection: { ...modelSelection, options: { "acp-allow-all": "on" } },
          },
          run.signal,
        ),
      ).rejects.toThrow("acp-allow-all");
      expect(calls).toHaveLength(2);
      const unchanged = { ...client, setConfigOption: async () => snapshot.configOptions };
      await expect(
        configureAgent(
          id,
          unchanged,
          snapshot,
          {
            ...run,
            accessMode: "approval-required",
            modelSelection,
          },
          run.signal,
        ),
      ).rejects.toThrow("did not apply");
    },
  );

  it("ignores unadvertised modes and rejects unrestricted modes in an approval-required run", async () => {
    const run = context();
    for (const mode of ["missing", "bypassPermissions"]) {
      const configured = expect(
        configureAgent(
          "generic",
          { setModel: async () => undefined } as unknown as Parameters<typeof configureAgent>[1],
          {
            sessionId: "s",
            metadata: {},
            configOptions: [],
            modes: {
              currentModeId: "ask",
              availableModes: [{ id: "bypassPermissions", name: "Skip" }],
            },
          },
          { ...run, modelSelection: { ...run.modelSelection, options: { "agent-mode": mode } } },
          run.signal,
        ),
      );
      if (mode === "missing") await configured.resolves.toBeUndefined();
      else await configured.rejects.toThrow(/selected agent mode/);
    }
  });
  it("rechecks explicit settings when a model switch changes its supported values", async () => {
    const run = context();
    const option = {
      id: "effortLevel",
      name: "Effort",
      type: "select" as const,
      currentValue: "low",
      options: [{ value: "low", label: "Low" }],
    };
    const client = { setConfigOption: async () => [option] } as unknown as Parameters<
      typeof configureAgent
    >[1];
    await expect(
      configureAgent(
        "generic",
        client,
        {
          sessionId: "s",
          metadata: {},
          configOptions: [
            { ...option, id: "model", currentValue: "first" },
            { ...option, options: [{ value: "high", label: "High" }] },
          ],
        },
        run,
        run.signal,
      ),
    ).resolves.toBeUndefined();
  });
  it("waits for the selected Kiro model's delayed effort choices", async () => {
    const run = context();
    const session = new KiroSession();
    const calls: unknown[] = [];
    const client = {
      setConfigOption: async (_id: string, option: { id: string; value: unknown }) => {
        calls.push([option.id, option.value]);
        if (option.id === "model")
          setTimeout(
            () =>
              session.normalize({
                sessionUpdate: "config_option_update",
                configOptions: [
                  {
                    id: "model",
                    type: "select",
                    name: "Model",
                    currentValue: "other",
                    options: [{ value: "other", name: "Other" }],
                  },
                  {
                    id: "effortLevel",
                    type: "select",
                    name: "Effort",
                    currentValue: "low",
                    options: [{ value: "high", name: "High" }],
                  },
                ],
              }),
            50,
          );
        return [];
      },
    } as unknown as Parameters<typeof configureAgent>[1];
    await configureAgent(
      "kiro",
      client,
      { sessionId: "s", metadata: {}, configOptions: [] },
      run,
      run.signal,
      session,
    );
    expect(calls).toEqual([
      ["autopilot", "off"],
      ["model", "other"],
      ["effortLevel", "high"],
    ]);
  });
  it("separates Kiro child frames and preserves non-login prompt errors", () => {
    const session = new KiroSession();
    const hooks = agentHooks("kiro", "Kiro", session);
    const context = { operation: "prompt", providerSessionReference: "s", stderrTail: "" } as const;
    const error = Object.assign(new Error("The model 'x' is not available"), { code: -32000 });
    expect(hooks.classifyError(error, context)?.message).toContain("not available");
    expect(hooks.classifyError(new Error("Authentication required"), context)).toMatchObject({
      code: "unauthorized",
      message: expect.stringContaining("Sign in"),
    });
    expect(
      hooks.toolUpdates?.({
        id: "call",
        title: "invoke_sub_agent",
        meta: { kiro: { kind: "agent-subtask", agentSubtaskId: "child" } },
        rawInput: { name: "Helper", prompt: "Review" },
      }),
    ).toMatchObject([{ kind: "subagent", key: "child", title: "Helper", prompt: "Review" }]);
    expect(
      session.normalize({
        sessionUpdate: "agent_message_chunk",
        _meta: { kiro: { agentSubtaskId: "child" } },
        content: { type: "text", text: "Child only" },
      }),
    ).toMatchObject([{ nodeKey: "child" }]);
  });
  it.each(["acp", "kiro", "fx"] as const)(
    "supports native image delivery on %s when the agent advertises it",
    (kind) => {
      const agent =
        kind === "acp" ? driver : new AcpAgentDriver({ kind, executable: process.execPath });
      expect(agent.capabilities.messageAttachments.nativeImages).toMatchObject({
        steering: false,
        mediaTypes: expect.arrayContaining(["image/png"]),
      });
    },
  );
  it("presents offered approvals and surfaces Copilot subagent calls", () => {
    const hooks = agentHooks("github-copilot-cli");
    expect(
      hooks.permissionChoices({
        toolCall: { id: "a" },
        options: [
          { id: "1", label: "Once", kind: "allow_once" },
          { id: "2", label: "Always", kind: "allow_always" },
        ],
      }),
    ).toEqual([
      { label: "Once", optionId: "1", hint: "allow-once" },
      { label: "Always", optionId: "2", hint: "other" },
    ]);
    expect(
      hooks.toolUpdates?.({ id: "task", rawInput: { agent_type: "worker", prompt: "inspect" } }),
    ).toMatchObject([{ kind: "subagent", state: "started", title: "worker" }]);
  });
});

describe("registry extensions", () => {
  it("keeps Devin child messages and streamed tool names separate, and excludes plan bypass", () => {
    const hooks = agentHooks("devin");
    const options = [
      { id: "plan_bypass", kind: "allow_once", label: "Bypass" },
      { id: "review", kind: "allow_once", label: "Review" },
    ];
    const request = { options, toolCall: { id: "plan" } };
    expect(
      hooks.permissionDisposition?.(request, { ...context(), accessMode: "full-access" }),
    ).toBe("ask");
    expect(hooks.permissionChoices(request).map((choice) => choice.optionId)).toEqual(["review"]);
    expect(
      hooks.normalizeUpdate?.({
        sessionUpdate: "tool_call",
        toolCallId: "search",
        title: "Tool",
        _meta: { "cognition.ai/inferenceToolName": "Search" },
      }),
    ).toMatchObject([{ toolCall: { title: "Search" } }]);
    expect(
      hooks.toolUpdates?.({
        id: "a",
        meta: { "cognition.ai/subagent_started": { agentId: "child", task: "Review" } },
      }),
    ).toMatchObject([
      { key: "child", prompt: "Review", state: "started", sessionReference: "child" },
    ]);
    expect(
      hooks.normalizeUpdate?.({
        sessionUpdate: "agent_message_chunk",
        _meta: {
          "cognition.ai/subagent_context": { parentAgentId: "child" },
          "cognition.ai/streamingMessageId": "m1",
        },
        content: { type: "text", text: "Reviewing" },
      }),
    ).toMatchObject([{ nodeKey: "child", messageId: "m1", text: "Reviewing" }]);
    expect(
      hooks.toolUpdates?.({
        id: "a",
        meta: {
          "cognition.ai/subagent_completed": {
            agentId: "child",
            success: false,
            summary: "Failed",
          },
        },
      }),
    ).toMatchObject([{ key: "child", result: "Failed", state: "failed" }]);
  });
  it("folds Droid's required choices and routes a custom response to its companion", () => {
    const parse = agentHooks("factory-droid").extractElicitationForm!;
    const question = {
      type: "string",
      title: "Theme",
      description: "Pick a theme",
      oneOf: [
        { const: "option_1", title: "Light" },
        { const: "other", title: "Other" },
      ],
    };
    const request = {
      mode: "form",
      message: "Choose",
      requestedSchema: {
        type: "object",
        required: ["question_1"],
        properties: { question_1: question, question_1_other: { type: "string" } },
      },
    };
    const form = parse(request);
    expect(form?.fields).toMatchObject([
      { id: "question_1", custom: true, choices: [{ value: "option_1", label: "Light" }] },
    ]);
    expect(form?.respond({ question_1: ["Midnight"] })).toEqual({
      action: "accept",
      content: { question_1: "other", question_1_other: "Midnight" },
    });
    expect(form?.respond({ question_1: ["option_1"] })).toEqual({
      action: "accept",
      content: { question_1: "option_1" },
    });
    expect(form?.respond({})).toEqual({ action: "cancel" });
    expect(
      parse({
        ...request,
        requestedSchema: { ...request.requestedSchema, properties: { question_1: question } },
      }),
    ).toBeUndefined();
  });
  it("detects a Kimi provider failure only in the current private main turn", async () => {
    const watch = agentHooks("kimi-code").watchPromptOutcome!;
    const session = "session_123";
    const directory = join(home, ".kimi-code", "sessions", "workspace", session, "agents", "main");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "wire.jsonl");
    const event = (agentId: string, reason: string) =>
      JSON.stringify({
        type: "turn.ended",
        reason,
        agentId,
        error: { code: "provider.rate_limit", message: "Limit reached" },
      }) + "\n";
    const setup = { context: context(), providerSessionReference: session };
    const result = { stopReason: "end_turn" };
    const text = { assistantText: "", reply: "" };
    await writeFile(file, event("main", "failed"));
    const check = await watch(setup);
    await appendFile(file, event("child", "failed") + event("main", "completed"));
    expect(await check?.(result, text)).toBeUndefined();
    const next = await watch(setup);
    await appendFile(file, event("main", "failed"));
    expect(await next?.(result, text)).toMatchObject({
      error: { code: harnessUsageLimitFailureCode, message: "Limit reached" },
    });
    expect(await watch({ ...setup, providerSessionReference: "../other" })).toBeUndefined();
    expect(agentHooks("generic", "kimi-code").watchPromptOutcome).toBeUndefined();
  });
});

it("matches Kiro's injection receipt to the queued message and stops waiting on cancellation", async () => {
  const kiro = new KiroSession();
  const client = { requestExtension: async () => ({ queued: true, messageId: "ours" }) };
  const controller = new AbortController();
  let delivered = false;
  const result = kiro.steer(client, "session", "follow up", controller.signal).then(() => {
    delivered = true;
  });
  const receipt = (messageId: string, sessionId = "session") =>
    kiro.normalize(
      {
        sessionUpdate: "session_info_update",
        _meta: { kiro: { kind: "steering_injected", messageId } },
      },
      sessionId,
    );
  receipt("someone-else");
  receipt("ours", "child");
  await Promise.resolve();
  await Promise.resolve();
  expect(delivered).toBe(false);
  receipt("ours");
  await result;
  expect(delivered).toBe(true);
  const interrupted = kiro.steer(client, "session", "another", controller.signal);
  controller.abort();
  await expect(interrupted).rejects.toThrow("not confirmed");
  await expect(
    kiro.steer(
      { requestExtension: async () => ({ queued: false }) },
      "session",
      "again",
      new AbortController().signal,
    ),
  ).rejects.toThrow("did not queue");
});
it("only marks fx prompts for steering when this process advertises it", () => {
  const meta = agentHooks("fx").steerPromptMetadata!;
  const init = {
    agentCapabilities: {},
    authMethods: [],
    metadata: {},
    protocolVersion: 1 as const,
  };
  expect(meta(init)).toBeUndefined();
  expect(
    meta({ ...init, agentCapabilities: { _meta: { fx: { steering: false } } } }),
  ).toBeUndefined();
  expect(meta({ ...init, agentCapabilities: { _meta: { fx: { steering: true } } } })).toEqual({
    fx: { steer: true },
  });
  expect(agentHooks("generic", "fx").steerPromptMetadata).toBeUndefined();
});
