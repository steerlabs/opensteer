// The scripted Codex app server, as an engine that can be signed in with a key and says so: alone
// it always reports the subscription of the person it stands for, and knows no `login`.
import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";

const key = join(process.env.CODEX_HOME ?? process.cwd(), "signed-in-with-a-key");
if (process.argv.includes("login")) {
  if (!(await text(process.stdin)).trim()) process.exit(1);
  writeFileSync(key, "");
} else if (process.argv.includes("logout")) rmSync(key, { force: true });
else serve();

function serve() {
  const engine = spawn(process.execPath, process.argv.slice(2), {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const reads = new Set();
  createInterface({ input: process.stdin })
    .on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "account/read") reads.add(id);
      engine.stdin.write(`${line}\n`);
    })
    .on("close", () => engine.stdin.end());
  createInterface({ input: engine.stdout }).on("line", (line) => {
    // Some of its scenes say things that are no protocol at all, which pass as they are.
    if (reads.size && existsSync(key)) {
      const message = JSON.parse(line);
      if (reads.delete(message.id)) {
        message.result.account = { type: "apiKey" };
        return process.stdout.write(`${JSON.stringify(message)}\n`);
      }
    }
    return process.stdout.write(`${line}\n`);
  });
  engine.on("exit", (code) => process.exit(code ?? 1));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => engine.kill(signal));
}
