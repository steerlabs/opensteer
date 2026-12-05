---
name: computers
description: Use Opensteer SSH access for another computer’s files, commands or forwarded ports. Manage computers and access sessions.
---

# Opensteer Computers

The latest other-computers note is this Run's SSH inventory (aliases, platform, online state, live memory/tasks/power, shared folders, command/forwarding permissions, Mac Full Disk Access, and Home alias/Agent home path when running remotely). Ordinary `ssh`, `scp`, `sftp`, `rsync` and `git` use those aliases directly; omitted computers cannot be addressed here (relay the note's reason rather than inventing setup advice).

`computer_list` lists all visible computers/phones (`computerId`, online, `canRunTasks`, `temporary`, live stats, switches, sessions) without granting SSH. Pass `computerId` to `opensteer_task_delegate`/`opensteer_task_create` to run tasks elsewhere. Use `opensteer_command` for `machine.rename`, `machine.revoke`, or `machine.access.session.stop` when authorized; enrollment/pairing/new grants need the person.

Use opensteer:computer-use to see or operate Mac app interfaces and phone screens (Android Agent Phones and Mac-driven iPhones). Phones are not SSH hosts; reach Mac-driven iPhones only through `computer_use`, never their Mac's shell (removing the iPhone leaves its Mac; removing the Mac leaves the iPhone disconnected). Other USB Android phones attached to a computer use `adb` in that computer's authorized shell.

Shared folders constrain SFTP and default SCP, not authorized commands. Preserve generated SSH config and host-key pins (report failures rather than bypassing). Keep the SSH process alive while remote work runs and verify terminal outcomes.

- [SSH](references/ssh.md): session lifetime, path rules, sandbox limits.
- [Access](references/access.md): omitted computers, macOS Full Disk Access, refusal messages.
