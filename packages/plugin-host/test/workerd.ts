import { spawnSupervised, type SupervisedProcess } from "@opensteer/harness/process-supervisor";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hostWorkerArtifact } from "../src/worker-artifact.ts";
import { buildHost } from "../scripts/build.mjs";

const binary = (createRequire(import.meta.url)("workerd") as { default: string }).default;
const secret = () => randomBytes(32).toString("hex");
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener address");
  return address.port;
}
async function close(server: Server) {
  server.closeAllConnections();
  server.close();
  await once(server, "close");
}

export class Workerd {
  readonly #credentialSecret = secret();
  readonly #home: Server;
  readonly #provider: Server;
  #directory = "";
  #child?: SupervisedProcess;
  #pid: number | undefined;
  #log = "";
  url = "";
  token = "";
  constructor(home: RequestListener, provider: RequestListener) {
    this.#home = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer " + this.#homeToken) {
        res.writeHead(401).end();
        return;
      }
      home(req, res);
    });
    this.#home.maxRequestsPerSocket = 1;
    this.#provider = createServer(provider);
  }
  #homeToken = "";
  get pid() {
    return this.#pid;
  }
  get log() {
    return this.#log;
  }
  async start() {
    this.#directory = await mkdtemp(join(tmpdir(), "opensteer-workerd-"));
    try {
      await Promise.all([
        mkdir(join(this.#directory, "objects")),
        mkdir(join(this.#directory, "builds")),
        buildHost(this.#directory),
        listen(this.#home),
        listen(this.#provider),
      ]);
      await this.restart();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
  async #halt() {
    await this.#child?.terminate(5000);
  }
  async restart() {
    await this.#halt();
    const address = (server: Server) =>
      JSON.stringify("127.0.0.1:" + (server.address() as { port: number }).port);
    const socket = createServer();
    const port = await listen(socket);
    await close(socket);
    this.url = "http://127.0.0.1:" + port;
    this.token = secret();
    this.#homeToken = secret();
    const config = join(this.#directory, "config.capnp");
    const { module, wasm, vendor } = hostWorkerArtifact();
    const file = (path: string) => JSON.stringify(path.split(/[\\/]/u).at(-1));
    await writeFile(
      config,
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
 services = [
  (name="main", worker = .host),
  (name="store", disk=(path="objects", writable=true)),
  (name="builds", disk=(path="builds", writable=false)),
  (name="home", external=(address=${address(this.#home)}, http=())),
  (name="provider", external=(address=${address(this.#provider)}, http=(forwardedProtoHeader="x-forwarded-proto")))
 ],
 sockets = [(name="http", address="127.0.0.1:${port}", http=(), service="main")]
);
const host :Workerd.Worker = (
  modules = [
   (name="host.js", esModule=embed ${file(module)}),
   (name="esbuild.wasm", wasm=embed ${file(wasm)}),
   (name="vendor.json", text=embed ${file(vendor)})
  ],
  compatibilityDate="2026-07-30", compatibilityFlags=["nodejs_compat","enable_request_signal"],
  durableObjectNamespaces=[(className="PluginHost",uniqueKey="opensteer-plugin-host",enableSql=true)],
  durableObjectStorage=(localDisk="store"),
  bindings=[
    (name="PLUGINS",durableObjectNamespace="PluginHost"),
    (name="LOADER",workerLoader=()),
    (name="BUILDS",service="builds"), (name="HOME",service="home"),
    (name="PUBLIC_FETCH",service="provider"),
    (name="HOST_TOKEN",text="${this.token}"),(name="HOME_TOKEN",text="${this.#homeToken}"),
    (name="CREDENTIAL_SECRET",text="${this.#credentialSecret}"),
    (name="NPM_REGISTRY",text="https://packages.example.com")
  ]
);`,
    );
    this.#log = "";
    const deadline = AbortSignal.timeout(15000);
    // The Home's own launcher (host-launch.ts) runs workerd under the same supervisor.
    const started = Promise.withResolvers<number>();
    const child = spawnSupervised({
      executable: binary,
      args: ["serve", config, "--experimental"],
      cwd: this.#directory,
      environment: {},
      privateEnvironment: true,
      onTargetStarted: started.resolve,
      stdin: "closed",
      output: "raw",
    });
    this.#child = child;
    const output = (chunk: Buffer) => {
      this.#log = (this.#log + chunk.toString()).slice(-8000);
    };
    child.child.stdout.on("data", output);
    child.child.stderr.on("data", output);
    let ended = false;
    const exited = child.exited.then(() => {
      ended = true;
      throw new Error("workerd exited while starting: " + this.log);
    });
    this.#pid = await Promise.race([started.promise, exited]);
    while (!deadline.aborted && !ended) {
      const ready = await this.request("/__host/health", { signal: deadline }).then(
        async (r) => r.ok && ((await r.json()) as { ok: boolean }).ok,
        () => false,
      );
      if (ready) return;
      await delay(100);
    }
    throw new Error("workerd failed its health check: " + this.log);
  }
  request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + this.token);
    return fetch(this.url + path, { signal: AbortSignal.timeout(30000), ...init, headers });
  }
  async put(digest: string, code: string) {
    await writeFile(join(this.#directory, "builds", digest + ".js"), code);
  }
  async stop() {
    await this.#halt();
    await Promise.all([this.#home, this.#provider].filter((s) => s.listening).map(close));
    if (this.#directory) await rm(this.#directory, { force: true, recursive: true });
  }
}
