# SSH commands and sessions

Reachable computers are ordinary SSH hosts: `ssh`, `scp`, `sftp`, `rsync` and `git` work directly, with no extra CLI or setup. Remote paths are absolute or relative to the remote home (`~` and `~/x` work; `~user` paths are refused). Quote paths with spaces for both shells.

- **Non-interactive only:** bare `ssh host`, `ssh -t` and tools that need a TTY fail with `Opensteer does not provide interactive terminals; run a command.` (exit 126). For a port forward alone, use `-N` (`ssh -N -L 8080:localhost:8080 host`).
- **Execution and shares:** commands run as that computer's Opensteer account, from its home, with its logins and network. Away from Home, the Home appears as an SSH host for Agent home (`AGENTS.md`, `memory/`, `skills/`). Where commands are allowed, `sftp` and `scp` reach every file that account can, except, on Windows, links and network drives that hold no saved folder: use a command for those. Where commands are off, `sftp` and plain `scp` work only inside the shared folders, and `scp -O`, `rsync` and `git` are refused, because each runs a remote command.
- **Lifetime:** a session ends when the local `ssh` exits or this Run ends, terminating the remote command's process group. `nohup` and a trailing `&` do not keep work alive. Processes that escape their tracked process group — `setsid` and anything else that starts a new one — are outside the termination guarantee.
- **Idle timeout:** Activity is bytes in either direction, a channel opening, or a request on the session — not output alone. A session with no activity at all for 30 minutes is terminated mid-run, taking a silent command with it. Interrupted transfers do not resume by themselves (`rsync` resumes on rerun; `scp` restarts).
- **Environment limits:**
  - On Codex, machine access is only set up in Full access mode, on every kind of Runner. Otherwise no computers are listed, and a Full access Run is needed.
  - When the note lists no computers, it says why in one sentence. Relay that sentence without guessing causes.
  - On Linux cloud Runners, this Run's sandbox may connect to any local Unix socket while machine access is set up.
  - The inventory is a snapshot from Run start: an offline host may be up now, and newly enrolled or shared hosts appear next Run. Renaming changes aliases for future Runs only.
