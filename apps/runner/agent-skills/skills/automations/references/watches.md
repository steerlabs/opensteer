# Continuous watches

A watch is a long-lived script that Opensteer keeps running; it cannot be run manually (`run_now`). A watch works only when its activation is healthy and you observe its intended effect.

A watch needs a durable `operationKey` per logical event, so a restart doesn't repeat effects, and a clean shutdown on signal. For example, with `node:fs/promises`:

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
