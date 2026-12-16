# Computer access and refusals

`computer_list` includes devices agents can't use, without granting SSH. Where the person set files and commands to Ask first, the first refused `ssh` or `sftp` asks them by itself and says so. Wait for that answer: it resumes in a new Run with rebuilt routes. Don't allow, and No access for the whole device, send no request. Never ask about an offline device, and don't ask again after Not now in this task.

## macOS Full Disk Access

The note reports per Mac whether macOS Full Disk Access is on for that computer's Runner process (required for separately authorized commands to read protected files; grants nothing by itself). When off, protected reads fail with `Operation not permitted` — retrying with `sudo`, alternate paths, or copies will not fix it.

If `access_request` is listed for this Run, call it with `ask: { kind: "computer", computerId, access: "full_disk_access" }` for that Mac and a one-sentence reason. Otherwise return the exact Mac alias and access needed to the delegating task. Wait for the result; if declined, carry on without those folders without re-asking. Once on, rerun in a new session.

## Refusals are settings

Do not rewrite commands, hunt for alternate routes, or retry settings refusals (report and continue). In these examples `example-mac` is the computer's name as shown in Opensteer, which is not always the alias you typed. Other refusals exist; the common refusals are:

- `example-mac does not allow commands from other computers.` — commands off; sftp/scp still work inside shares, while `rsync` and `git` do not, because both run a command on the far side.
- `Opensteer does not provide interactive terminals; run a command.`
- `Commands longer than 4096 bytes are refused.` — copy a script or shorten the command.
- `example-mac does not allow port forwarding from other computers.` — `-L` is off.
- `Not shared. example-mac shares: /Users/person/Pictures (read-only), /Users/person/Projects (read-write).` / `Not shared. example-mac shares no folders.`
- `Shared folder /Users/person/Pictures is read-only.`
- `Only shared folders can be changed. example-mac shares: /Users/person/Pictures (read-only), /Users/person/Projects (read-write).` — wrote to home or above a share.
- `SFTP ~user paths are not supported.` — use absolute or home-relative paths.

Pre-SSH refusals (offline, access off, too many connections) print a sentence and exit 255. Never pass `-o StrictHostKeyChecking=no`, `-o UserKnownHostsFile=/dev/null`, or custom `-F`, and never edit generated ssh config or `known_hosts` (report host-key failures).

The latest other-computers note is authoritative for this Run (overrides earlier notes; unlisted computers cannot be addressed even if in `computer_list`).
