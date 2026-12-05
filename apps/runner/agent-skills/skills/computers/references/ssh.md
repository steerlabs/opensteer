# SSH commands and sessions

Reachable computers are ordinary SSH hosts (`ssh`, `scp`, `sftp`, `rsync`, `git` work directly with no extra CLI or setup). Remote paths are absolute or relative to remote home (`~`/`~/x` work; `~user` paths are refused). Quote paths with spaces for both shells.

- **Non-interactive only:** bare `ssh host`, `ssh -t`, and TTY-requiring tools fail with `Opensteer does not provide interactive terminals; run a command.` (exit 126). Use `-N` for port-forward-only (`ssh -N -L 8080:localhost:8080 host`).
- **Execution & shares:** commands run as that computer's Opensteer account from its home with its logins/network. When away from Home, Home appears as an SSH host for Agent home (`AGENTS.md`, `memory/`, `skills/`). Shared folders bound `sftp` and plain `scp`, not authorized commands; `scp -O` is the exception (legacy protocol runs a remote command, so it requires commands allowed and is not bounded by shares).
- **Lifetime:** sessions end when the local `ssh` exits or this Run ends, terminating the remote command's process group. `nohup` and a trailing `&` do not keep work alive. Processes that escape their tracked process group — `setsid` and anything else that starts a new one — are outside the termination guarantee. Keep `ssh` alive until finished.
- **Idle timeout:** Activity is bytes in either direction, a channel opening, or a request on the session — not output alone. A session with no activity at all for 30 minutes is terminated mid-run, taking a silent command with it. Emit periodic output or split long silent work. Interrupted transfers do not auto-resume (`rsync` resumes on rerun; `scp` restarts).
- **Environment limits:**
  - On Codex, machine access is only set up in Full access mode, on every kind of Runner. Otherwise no computers are listed; say a Full access Run is needed.
  - When the note lists no computers, it says why in one sentence. Relay that sentence without guessing causes.
  - On Linux cloud Runners, this Run's sandbox may connect to any local Unix socket while machine access is set up.
  - Renaming changes aliases for future Runs only; current-Run aliases stay valid. The inventory is a Run-start snapshot (an offline host may now be up; newly enrolled/shared hosts appear next Run).
