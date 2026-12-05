# Continuous watches

A watch works only when its activation is healthy and you observe its intended effect. Watches run continuously and cannot be manually run (`run_now`).

Write a long-lived script using `node:fs/promises` (or equivalent), a durable `operationKey` per logical event, and clean shutdown on signal; test in your shell, then register (see `SKILL.md` for `ownTask: true` monitor setup and [running scripts](scripts.md) for CLI/MCP):

```js
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, watch, writeFile } from "node:fs/promises";

const automationId = process.env.OPENSTEER_AUTOMATION_ID;
const taskId = "<monitor-task-id>";
const stateDir = `automations/${automationId}`;
await mkdir(stateDir, { recursive: true });
const cursorPath = `${stateDir}/cursor`;
let cursor = Number(await readFile(cursorPath, "utf8").catch(() => "0"));

for await (const change of watch("./incoming")) {
  if (!change.filename) continue;
  const nextCursor = cursor + 1;
  execFileSync("opensteer", [
    "tool",
    "opensteer_task_send",
    JSON.stringify({
      delivery: "queue",
      freshContext: true,
      message: `Check ${change.filename}. State: ${stateDir}/. Queue real finds to asking task in ${stateDir}/destination.json. Briefly record what happened.`,
      operationKey: `folder:${nextCursor}`,
      taskId,
    }),
  ]);
  await writeFile(`${cursorPath}.next`, String(nextCursor));
  await rename(`${cursorPath}.next`, cursorPath);
  cursor = nextCursor;
}
```

Filesystem events are hints, not a durable queue; reconcile directory contents when missed events matter.
