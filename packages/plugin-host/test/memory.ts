import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { provideBuiltProcessSupervisor } from "../../../scripts/process-supervisor-path.ts";
import { Home } from "./home.ts";

provideBuiltProcessSupervisor(process.env, resolve(import.meta.dirname, "../../.."));
const home = new Home();
const sample = (phase: string) => {
  const rss = Number(
    execFileSync("ps", ["-o", "rss=", "-p", String(home.worker.pid)], { encoding: "utf8" }),
  );
  console.log(phase, Math.round(rss / 1024), "MiB RSS");
};
await home.worker.start();
try {
  sample("Ready");
  const { digest } = await home.stage("test", {
    "index.ts": `
    import {Effect} from "effect";
    import {HttpRouter,HttpServerResponse} from "effect/http";
    import {SqlClient} from "effect/sql";
    export const app=HttpRouter.add("GET","/read",Effect.gen(function*(){
      const sql=yield* SqlClient.SqlClient;
      return HttpServerResponse.jsonUnsafe(yield* sql\`SELECT 1\`);
    }));`,
  });
  sample("Compiled");
  async function callAll() {
    for (let i = 0; i < 50; i++) {
      const plugin = "sample-" + i;
      home.builds.set(plugin, digest);
      await home.decode(await home.request("/read", {}, { plugin, user: "alice" }));
    }
  }
  await callAll();
  sample("50 plugins");
  await delay(120000);
  sample("Idle for 120 seconds");
  await callAll();
  sample("50 recalled");
} finally {
  await home.worker.stop();
}
