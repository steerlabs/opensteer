#!/usr/bin/env node
// A local ACP process that exercises the same CLI discovery paths as installed
// engines. It reads the file from the path in the prompt, never from test state.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

function send(value) {
  console.log(JSON.stringify(value));
}
const engine = basename(process.argv[1]);
const mode = {
  id: "mode",
  name: "Mode",
  type: "select",
  currentValue: "ask",
  options: [{ value: "ask", name: "Ask" }],
};
const model = {
  id: "model",
  name: "Model",
  type: "select",
  currentValue: "fixture-model",
  options: [{ name: "Fixture", value: "fixture-model" }],
};
const configOptions = engine === "fx" ? [model, mode] : [model];
const sessionId = randomUUID();

switch (process.argv[2]) {
  case "--version":
    console.log(engine === "fx" ? "fx 0.0.20" : "kiro-cli 3.10.3");
    break;
  case "whoami":
    send({ accountType: "BuilderId" });
    break;
  case "chat":
    send({ default_model: "fixture-model", models: [{ model_id: "fixture-model" }] });
    break;
  case "status":
    send({ auth: process.env.FX_PROVIDER ? "missing" : "configured", model: "fixture-model" });
    break;
  case "models":
    send({ ids: ["fixture-model"] });
    break;
  case "acp": {
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = (result) => send({ jsonrpc: "2.0", id, result });
      const update = (value) =>
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: params.sessionId, update: value },
        });
      // Some engines state their context size before anything else, even ahead of a refusal.
      if (method === "session/prompt")
        update({ sessionUpdate: "usage_update", size: 200_000, used: 1_234 });
      // Catalog probes have no tool server. Keep those healthy and reject only a real Run.
      if (
        process.argv[3] === method &&
        (method === "session/prompt" || params.mcpServers?.length)
      ) {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
        continue;
      }
      switch (method) {
        case "initialize":
          reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
          break;
        case "_kiro/config/template":
          reply({ configOptions: [] });
          break;
        case "session/new":
          reply({ sessionId, configOptions });
          break;
        case "session/load":
        case "session/set_config_option":
          reply({ configOptions });
          break;
        case "session/prompt": {
          const text = params.prompt.map((part) => part.text).join("\n");
          const path = /Readable path: ([^\n]+)/u.exec(text)?.[1];
          const history = text.slice(
            0,
            Math.max(0, text.indexOf("[End Opensteer earlier conversation]")),
          );
          const receipt = {
            engine,
            file: path ? readFileSync(path.trim(), "utf8") : null,
            previousReference:
              [...history.matchAll(/Reference ([\da-f-]{36})/gu)].at(-1)?.[1] ?? null,
          };
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify(receipt) },
          });
          reply({ stopReason: "end_turn" });
          break;
        }
        case "session/close":
          reply({});
          break;
        default:
          send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } });
      }
    }
    break;
  }
  default:
    process.exitCode = 2;
}
