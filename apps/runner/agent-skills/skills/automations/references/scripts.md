# Running automation scripts

Registered script text (at most 256 KiB) runs on the task's computer in its working folder, as a file kept elsewhere: a relative `import` of a file beside your source fails. Only such a run has the `opensteer` command and the variables below: in your own shell, test everything around those calls. A script never has Browser Harness.

A script that wakes its own task, whole:

```js
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const { taskId, firingId } = JSON.parse(readFileSync(process.env.OPENSTEER_EVENT, "utf8"));
const input = { taskId, delivery: "queue", operationKey: firingId, message: "What to look at" };
const call = [process.env.OPENSTEER_CLI, "tool", "opensteer_task_send", JSON.stringify(input)];
execFileSync(process.execPath, call, { stdio: "inherit" });
```

- **Interpreter:** omit `script.interpreter` for Node (`.mjs`), or pass argv starting with a command on `PATH` or an absolute path, such as `["python3"]`, `["bash"]` or `["node", "--experimental-strip-types"]`. Relative paths are refused.
- **Opensteer calls:** `opensteer tool <name> '<json>'` (`opensteer tools --names` lists tools; the launcher is on `PATH`; `OPENSTEER_CLI` is its Node module, for `node "$OPENSTEER_CLI"`), or MCP at `OPENSTEER_MCP_URL` with `Authorization: Bearer $OPENSTEER_MCP_TOKEN`. CLI exit codes: `0` done, `1` local or usage error, `2` refused (nothing happened), `3` outcome unknown (don't blindly retry side effects). Program tools include `computer_use`, `tab_*`, `plugin_*`, `ask_person`, `send_to_person`, `opensteer_task_send` and `opensteer_task_delegate`, and `browser_use` only where the list has it; a script can wait on a `delegationId` with `opensteer_delegation_wait` or a `taskId` with `opensteer_task_wait`.
- **Browser:** wake an agent to look, or connect a CDP client: when the task has browser access, `OPENSTEER_CDP_URL` and `OPENSTEER_CDP_TOKEN` point to the Runner's local proxy.
- **Event file:** `OPENSTEER_EVENT` names a UTF-8 JSON file per firing:
  - Always `{ automationId, firingId, taskId, firedAt, kind: "schedule"|"webhook"|"manual"|"watch" }` (also `OPENSTEER_AUTOMATION_ID` and `OPENSTEER_FIRING_ID`).
  - Optionally `payload` (schedule or `run_now`), `scheduledFor` (`schedule`), or `request: { method, path, query, headers, bodyBytes, bodyPath? }` (`webhook`, raw body bytes on disk).
- **Secrets:** arrive only as `OPENSTEER_SECRET_<NAME>` environment variables. Read tools never return them (`opensteer_automation_read` lists names only), but the script and anyone who can edit it can read them. Never print a secret: stdout and stderr tails are recorded. A value an agent sets passes through its model provider and session, and a value in a shell command, reason or message is recorded as ordinary text. The person manages secrets on the automation page; a full-access agent in the automation's lineage can set them with `opensteer_command` `trigger.secrets.set` (`set`) or remove them (`remove`, except under selected grants); a lower-access agent proposes `names` and a `reason`, without values, for the person to enter.
- **Exit and logs:** exit `0` is `succeeded`, `3` is `unknown` (never retried), any other non-zero is `failed`. The last 64 KiB of stdout and stderr is kept for the last 100 completed firings (16 KiB for watches).
- **Concurrency:** one firing at a time. Overlapping schedule ticks collapse into one waiting firing; webhooks queue up to 100 waiting firings before answering HTTP 429 (raw body at most 256 KiB). Where a call only says that something is new, let the script look for itself and keep a cursor: of several calls at once the first takes every find, and the others exit `0` without waking an agent. A watch that exits unexpectedly restarts with exponential backoff and notifies its task once after 3 stops in the window.
