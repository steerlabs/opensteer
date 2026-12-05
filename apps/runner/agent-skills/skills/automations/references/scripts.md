# Running automation scripts

Registered script text (max 256 KiB) runs on the task's computer in its working folder:

- **Interpreter**: omit `script.interpreter` for Node (`.mjs`), or pass argv starting with a command on `PATH` or absolute path (e.g. `["python3"]`, `["bash"]`, `["node", "--experimental-strip-types"]`); relative paths are refused.
- **Opensteer calls**: `opensteer tool <name> '<json>'` (`opensteer tools --names` lists tools; launcher on `PATH` and `OPENSTEER_CLI`) or MCP at `OPENSTEER_MCP_URL` with `Authorization: Bearer $OPENSTEER_MCP_TOKEN`. Exit codes: `0` done, `1` local/usage error, `2` refused (provably nothing happened), `3` outcome unknown (do not blindly retry side effects).
- **Browser CDP**: when the task has browser access, `OPENSTEER_CDP_URL` and `OPENSTEER_CDP_TOKEN` point to the Runner's local proxy.
- **Event file (`OPENSTEER_EVENT`)**: UTF-8 JSON file per firing:
  - Always: `{ automationId, firingId, taskId, firedAt, kind: "schedule"|"webhook"|"manual"|"watch" }` (also `OPENSTEER_AUTOMATION_ID`, `OPENSTEER_FIRING_ID`).
  - Optional `payload` (schedule/`run_now`), `scheduledFor` (`schedule`), or `request: { method, path, query, headers, bodyBytes, bodyPath? }` (`webhook`, raw bytes on disk).
- **Secrets**: arrive only as `OPENSTEER_SECRET_<NAME>` env vars; not returned by read tools (`opensteer_automation_read` lists names only), though scripts and anyone who can edit them can read them. Never print secret values (stdout/stderr tails are recorded). Values set by an agent pass through its model provider/session; values in shell commands/reasons/messages are recorded as ordinary text. Person manages secrets on the automation page; full-access agents in lineage can set via `opensteer_command` (`trigger.secrets.set` with `set`) or remove (`remove`, except selected grants); lower-access agents propose `names` + `reason` (no values) for the person to enter.
- **Exit & logs**: `0` = `succeeded`, `3` = `unknown` (never auto-retried), other non-zero = `failed`. Keeps 64 KiB stdout/stderr tail for last 100 completed firings (16 KiB for watches).
- **Concurrency**: one firing at a time. Overlapping schedule ticks collapse into one waiting firing; webhooks queue up to 100 waiting firings before HTTP 429 (max 256 KiB raw body). Opensteer never auto-retries firings. Watch unexpected exits restart with exponential backoff and notify the task once after 3 stops in the window.
