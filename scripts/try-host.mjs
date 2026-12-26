import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

// Only committed bytes go to Docker. In particular never send a local dump, ignored
// environment files or generated assets in this checkout to a remote builder.
function build() {
  if (run("git", ["status", "--porcelain"]))
    throw new Error("Commit your changes before building.");
  const revision = run("git", ["rev-parse", "HEAD"]);
  const version = JSON.parse(run("git", ["show", revision + ":package.json"])).version;
  const dir = mkdtempSync(join(tmpdir(), "opensteer-try-"));
  try {
    const archive = join(dir, "source.tar");
    execFileSync("git", ["archive", revision, "-o", archive]);
    const tag = "opensteer-try:" + revision;
    const input = openSync(archive, "r");
    try {
      execFileSync(
        "docker",
        [
          "build",
          "--target",
          "host",
          "-f",
          "deploy/container/Containerfile",
          "--build-arg",
          "OPENSTEER_RELEASE_VERSION=" + version,
          "--build-arg",
          "OPENSTEER_SOURCE_REVISION=" + revision,
          "--provenance=false",
          "--load",
          "--tag",
          tag,
          "-",
        ],
        { stdio: [input, "inherit", "inherit"] },
      );
    } finally {
      closeSync(input);
    }
    // An iidfile can name the config, while the Docker image store addresses the manifest.
    return run("docker", ["image", "inspect", "--format", "{{.Id}}", tag]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Keep the Host off every network. Only a loopback client can initiate a connection,
// through Docker's stdin/stdout. HTTP and WebSocket both use the same byte stream.
async function serve(container, claim) {
  const server = createServer((client) => {
    const child = spawn("docker", [
      "exec",
      "-i",
      container,
      "node",
      "-e",
      'const socket = require("node:net").connect(4310, "127.0.0.1"); process.stdin.pipe(socket).pipe(process.stdout); socket.on("close", () => process.stdin.destroy());',
    ]);
    client.on("error", () => child.stdin.destroy());
    child.stdin.on("error", () => client.destroy());
    child.on("close", () => client.destroy());
    client.pipe(child.stdin);
    child.stdout.pipe(client);
  });
  server.listen(43171, "127.0.0.1");
  await once(server, "listening");
  console.log("Trial Home ready. Press Ctrl+C to discard it.");
  if (process.stdout.isTTY)
    console.log("Private setup link: http://127.0.0.1:43171/setup#token=" + claim);
  try {
    const { stdout } = await promisify(execFile)("docker", ["wait", container]);
    if (stdout.trim() !== "0") throw new Error("The trial Host stopped unexpectedly.");
  } finally {
    server.close();
  }
}

export async function host(action, path) {
  const back = action === "back";
  const id = back ? path : randomUUID();
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(id))
    throw new Error("Provide the trial ID printed at startup.");
  const image = back ? "unused" : build();
  if (action === "image") return console.log(image);
  const claim = randomBytes(32).toString("hex");
  const env = {
    ...process.env,
    TRIAL_ID: id,
    TRIAL_IMAGE: image,
    TRIAL_CLAIM: claim,
    TRIAL_SECRET: randomBytes(32).toString("hex"),
  };
  const args = [
    "compose",
    "--env-file",
    "/dev/null",
    "-p",
    "opensteer-try-" + id,
    "-f",
    resolve(import.meta.dirname, "../deploy/compose/try.yaml"),
  ];
  const compose = (cmd, input = "ignore") =>
    execFileSync("docker", [...args, ...cmd], { env, stdio: [input, "inherit", "inherit"] });
  const down = () => compose(["down", "--volumes"]);
  if (back) return down();
  console.log("Discard with node scripts/try.mjs host back " + id);
  process.once("SIGHUP", () => process.exit(129));
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
  process.once("exit", down);
  let stopped = false;
  try {
    const up = ["up", "--wait", "--wait-timeout", "90"];
    if (action === "check") {
      // A database copy is only for the updater. Never serve it or start its jobs.
      const input = openSync(path, "r");
      try {
        compose([...up, "postgres"]);
        compose(
          [
            "exec",
            "-T",
            "postgres",
            "pg_restore",
            "-U",
            "opensteer",
            "-d",
            "opensteer",
            "--exit-on-error",
            "--no-owner",
            "--no-acl",
          ],
          input,
        );
      } finally {
        closeSync(input);
      }
      compose([
        "run",
        "--rm",
        "-T",
        "--no-deps",
        "host",
        "node",
        "dist/deployment-transfer.js",
        "check-update",
      ]);
    } else {
      compose(up);
      const container = execFileSync("docker", [...args, "ps", "-q", "host"], {
        env,
        encoding: "utf8",
      }).trim();
      await serve(container, claim);
      // A clean stop from "back" already owns cleanup, including the volumes.
      stopped = true;
    }
  } finally {
    process.off("exit", down);
    if (!stopped) down();
  }
}
