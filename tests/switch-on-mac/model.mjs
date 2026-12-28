// TRIAL ONLY. A stand-in for the AI: it speaks the messages API, runs the one command a message
// names ("RUN: <command>") with the Bash tool, and then says what came back. No real AI is asked.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const key = process.env.SWITCH_MODEL_KEY;
const text = (content) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
const clean = (value) => value.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
const results = (message) =>
  Array.isArray(message.content)
    ? message.content.filter((block) => block.type === "tool_result")
    : [];
const id = (prefix) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 22)}`;

const server = createServer(async (incoming, outgoing) => {
  const url = new URL(incoming.url, "http://model");
  const json = (status, body) => {
    outgoing.writeHead(status, { "content-type": "application/json" });
    outgoing.end(JSON.stringify(body));
  };
  const given =
    incoming.headers["x-api-key"] ?? (incoming.headers.authorization ?? "").replace(/^Bearer /, "");
  if (given !== key)
    return json(401, { type: "error", error: { type: "authentication_error", message: "no" } });
  if (incoming.method === "GET" && url.pathname.startsWith("/v1/models"))
    return json(200, {
      data: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"].map((model) => ({
        type: "model",
        id: model,
        display_name: model,
        created_at: "2026-12-01T00:00:00Z",
      })),
      has_more: false,
      first_id: null,
      last_id: null,
    });
  let raw = "";
  for await (const chunk of incoming) raw += chunk;
  if (url.pathname.endsWith("/count_tokens"))
    return json(200, { input_tokens: Math.ceil(raw.length / 4) });
  if (url.pathname !== "/v1/messages")
    return json(404, { type: "error", error: { type: "not_found_error", message: "no" } });
  const body = JSON.parse(raw || "{}");
  const all = body.messages ?? [];
  // The last thing the person asked, and the result that came back for it, wherever the engine's own
  // notes stand. After a switch the engine is told that its turn was cut off: it then runs it again.
  const asked = all.findLastIndex(
    (message) =>
      message.role === "user" && !results(message).length && clean(text(message.content)),
  );
  const noted = all.findLastIndex(
    (message) => message.role === "user" && /your turn was cut off/.test(text(message.content)),
  );
  const cut = noted >= asked && noted >= 0 && !all.slice(noted + 1).flatMap(results).length;
  const said = cut
    ? all
        .filter((message) => message.role === "user")
        .map((message) => text(message.content))
        .join("\n")
    : clean(text(all[asked]?.content));
  const command = [...said.matchAll(/RUN: ([^\n]+)/g)].at(-1)?.[1];
  const back = cut
    ? undefined
    : all
        .slice(asked + 1)
        .flatMap(results)
        .at(-1);
  const bash = (body.tools ?? []).some((tool) => tool.name === "Bash");
  const block = back
    ? { type: "text", text: `Came back: ${clean(text(back.content)).slice(0, 600)}` }
    : command && bash
      ? {
          type: "tool_use",
          id: id("toolu"),
          name: "Bash",
          input: { command, description: "Run what was asked", timeout: 600000 },
        }
      : // Without a tool it is asked to name the task: by what the command says.
        { type: "text", text: (command?.replace(/^echo /, "") ?? `Answer: ${said}`).slice(0, 60) };
  console.log(
    new Date().toISOString().slice(11, 23),
    cut ? "cut off before" : "",
    (command ?? "").slice(0, 60),
    back ? "result came back" : block.type,
  );
  const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
  const usage = {
    input_tokens: Math.ceil(raw.length / 4),
    output_tokens: 20,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  const head = {
    id: id("msg"),
    type: "message",
    role: "assistant",
    model: body.model,
    stop_sequence: null,
  };
  if (!body.stream) return json(200, { ...head, content: [block], stop_reason: stop, usage });
  outgoing.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const event = (type, data) =>
    outgoing.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event("message_start", { message: { ...head, content: [], stop_reason: null, usage } });
  const isText = block.type === "text";
  event("content_block_start", {
    index: 0,
    content_block: isText ? { type: "text", text: "" } : { ...block, input: {} },
  });
  event("content_block_delta", {
    index: 0,
    delta: isText
      ? { type: "text_delta", text: block.text }
      : { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
  });
  event("content_block_stop", { index: 0 });
  event("message_delta", {
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  event("message_stop", {});
  outgoing.end();
});
server.listen(4190, "127.0.0.1", () => console.log("model listens"));
