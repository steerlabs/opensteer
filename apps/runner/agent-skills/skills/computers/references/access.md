# Computer access and refusals

The latest other-computers note is authoritative for this Run: it overrides earlier notes, and a computer it doesn't list cannot be addressed even if `computer_list` shows it.

`computer_list` includes devices agents can't use, without granting SSH. Where the person set files and commands to Ask first, the first refused `ssh` or `sftp` asks them by itself and says so; their answer resumes this task in a new Run with rebuilt routes. Don't allow, and No access for the whole device, send no request. Asking can't fix an offline device. Never ask again after Not now in this task.

## macOS Full Disk Access

The note reports per Mac whether macOS Full Disk Access is on for that computer's Runner process. It is required for separately authorized commands to read protected files, and grants nothing by itself. When it is off, protected reads fail with `Operation not permitted`, and `sudo`, other paths or copies will not get around it.

If `access_request` is listed for this Run, call it with `ask: { kind: "computer", computerId, access: "full_disk_access" }` for that Mac and a one-sentence reason. Otherwise return the exact Mac alias and access needed to the delegating task. If declined, carry on without those folders and don't ask again. Once it is on, rerun in a new session.

## Refusals are settings

A settings refusal is the person's choice: report it and carry on, without rewriting the command, hunting for another route or retrying. In these examples `example-mac` is the computer's name as shown in Opensteer, which is not always the alias you typed. Other refusals exist; the common refusals are:

- `example-mac does not allow commands from other computers.` — commands are off; sftp and scp still work inside shares, while `rsync` and `git` do not, because both run a command on the far side.
- `Opensteer does not provide interactive terminals; run a command.`
- `Commands longer than 4096 bytes are refused.` — copy a script over or shorten the command.
- `example-mac does not allow port forwarding from other computers.` — `-L` is off.
- `Not shared. example-mac shares: /Users/person/Pictures (read-only), /Users/person/Projects (read-write).` / `Not shared. example-mac shares no folders.`
- `Shared folder /Users/person/Pictures is read-only.`
- `Only shared folders can be changed. example-mac shares: /Users/person/Pictures (read-only), /Users/person/Projects (read-write).` — a write to the home folder or above a share.
- `SFTP ~user paths are not supported.` — use absolute or home-relative paths.

Refusals before SSH starts (offline, access off, too many connections) print a sentence and exit 255. Never pass `-o StrictHostKeyChecking=no`, `-o UserKnownHostsFile=/dev/null` or a custom `-F`, and never edit the generated ssh config or `known_hosts`; report host-key failures.
