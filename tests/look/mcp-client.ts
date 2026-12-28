/**
 * A small MCP client with a sign-in, for a test with made-up data. No packages needed.
 *
 *   tsx mcp-client.ts <MCP address, e.g. http://127.0.0.1:1234/mcp> [name]
 *
 * Prints, one line each: AUTHORIZE <url> | CONNECTED | TOOL ok, or FAILED <why> (exit code 1).
 *
 * With `--stay` as the last argument it stays connected after that. Each line on its input calls
 * the tool once more and prints TOOL ok, REFUSED <why> (the Home said no) or ERROR <why> (no
 * clear answer, for example no contact). It ends when its input ends.
 * Never prints a token or a code.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import type { AddressInfo } from "node:net";

const stay = process.argv.includes("--stay");
const [address, name = "Research agent"] = process.argv
  .slice(2)
  .filter((argument) => argument !== "--stay");
const waitMs = 5 * 60_000;
const callMs = 30_000;

type Json = Record<string, unknown>;

/** The Home answered, and the answer was an error of its own. */
class Refusal extends Error {}

function fail(why: string): never {
  console.log(`FAILED ${why}`);
  process.exit(1);
}

async function json(step: string, url: string, init: RequestInit = {}): Promise<Json> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(callMs) });
  const text = await response.text();
  if (!response.ok) {
    let error = "";
    try {
      error = String((JSON.parse(text) as Json)["error"] ?? "");
    } catch {}
    throw new Error(`${step}: HTTP ${response.status} ${error}`);
  }
  return JSON.parse(text) as Json;
}

function field(step: string, value: Json, key: string): string {
  const found = value[key];
  if (typeof found !== "string" || !found) throw new Error(`${step}: no ${key}`);
  return found;
}

/** The answer to request `id`, from a plain JSON body or from an event stream. */
async function answer(step: string, response: Response, id: number): Promise<Json> {
  if (!response.ok) throw new Error(`${step}: HTTP ${response.status}`);
  const pick = (message: Json) => {
    if (message["id"] !== id) return null;
    if (message["error"]) throw new Refusal(`${step}: ${JSON.stringify(message["error"])}`);
    return message["result"] as Json;
  };
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    const result = pick((await response.json()) as Json);
    if (!result) throw new Error(`${step}: no answer`);
    return result;
  }
  const decoder = new TextDecoder();
  let held = "";
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    held += decoder.decode(part, { stream: true }).replaceAll("\r\n", "\n");
    for (let end = held.indexOf("\n\n"); end >= 0; end = held.indexOf("\n\n")) {
      const data = held
        .slice(0, end)
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      held = held.slice(end + 2);
      const result = data ? pick(JSON.parse(data) as Json) : null;
      if (result) return result;
    }
  }
  throw new Error(`${step}: the stream ended without an answer`);
}

async function main() {
  if (!address) fail("usage: tsx mcp-client.ts <MCP address> [name]");
  const mcp = new URL(address);

  // Where to sign in.
  const about = await json(
    "resource",
    `${mcp.origin}/.well-known/oauth-protected-resource${mcp.pathname}`,
  );
  const resource = field("resource", about, "resource");
  const issuer = new URL(String((about["authorization_servers"] as unknown[] | undefined)?.[0]));
  const server = await json(
    "server",
    `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`,
  );

  // The answer comes back to this computer only.
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  let settle!: (query: URLSearchParams) => void;
  const returned = new Promise<URLSearchParams>((resolve) => (settle = resolve));
  const listener = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") return void response.writeHead(404).end();
    response.writeHead(200, { "content-type": "text/plain", connection: "close" });
    response.end("Done. You can close this page.");
    settle(url.searchParams);
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const redirect = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/callback`;

  const client = await json("register", field("server", server, "registration_endpoint"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }),
  });
  const clientId = field("register", client, "client_id");

  const authorize = new URL(field("server", server, "authorization_endpoint"));
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
    state,
    scope: "opensteer offline_access",
  }).toString();
  console.log(`AUTHORIZE ${authorize.href}`);

  let timer: NodeJS.Timeout | undefined;
  const query = await Promise.race([
    returned,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("nobody answered in 5 minutes")), waitMs);
    }),
  ]);
  clearTimeout(timer);
  listener.close();
  if (query.get("state") !== state) throw new Error("callback: wrong state");
  if (query.get("error")) throw new Error(`callback: ${query.get("error")}`);
  const code = query.get("code");
  if (!code) throw new Error("callback: no code");

  const tokens = await json("token", field("server", server, "token_endpoint"), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirect,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  const headers: Record<string, string> = {
    authorization: `Bearer ${field("token", tokens, "access_token")}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const post = (body: Json) =>
    fetch(mcp, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      signal: AbortSignal.timeout(callMs),
    });

  const first = await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1.0.0" },
    },
  });
  const session = first.headers.get("mcp-session-id");
  const hello = await answer("initialize", first, 1);
  if (session) headers["mcp-session-id"] = session;
  headers["mcp-protocol-version"] = field("initialize", hello, "protocolVersion");
  const ready = await post({ method: "notifications/initialized" });
  await ready.body?.cancel();
  if (!ready.ok) throw new Error(`initialized: HTTP ${ready.status}`);
  console.log("CONNECTED");

  // `discover` only lists what the person shared.
  let next = 2;
  const discover = async () => {
    const id = next++;
    const response = await post({
      id,
      method: "tools/call",
      params: { name: "discover", arguments: {} },
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      return `HTTP ${response.status}`;
    }
    const result = await answer("discover", response, id);
    return result["isError"] ? JSON.stringify(result["content"]) : null;
  };
  const refused = await discover();
  if (refused) throw new Error(`discover: ${refused}`);
  console.log("TOOL ok");
  if (!stay) process.exit(0);

  for await (const _line of createInterface({ input: process.stdin })) {
    try {
      const why = await discover();
      console.log(why ? `REFUSED ${why}` : "TOOL ok");
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      console.log(`${error instanceof Refusal ? "REFUSED" : "ERROR"} ${why}`);
    }
  }
  process.exit(0);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
