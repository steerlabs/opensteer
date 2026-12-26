---
name: computers
description: Use Opensteer SSH access for another computer’s files, commands or forwarded ports. Manage computers and access sessions.
---

# Opensteer Computers

The latest other-computers note is this Run's SSH inventory: aliases, platform, online state, live memory, tasks and power, whether all files or only shared folders are open, whether commands and port forwarding are allowed, Mac Full Disk Access, and, when this Run is away from Home, the Home's alias and Agent home path. Ordinary `ssh`, `scp`, `sftp`, `rsync` and `git` use those aliases directly. A computer the note omits cannot be addressed from this Run; relay the note's reason rather than inventing setup advice.

`computer_list` shows every visible computer and phone without granting SSH. `opensteer_command` covers `machine.rename`, `machine.revoke` and `machine.access.session.stop`; enrolling, pairing and new grants need the person.

Use opensteer:computer-use to see or operate Mac app interfaces and phone screens (Android Agent Phones and Mac-driven iPhones). Phones are not SSH hosts: a Mac-driven iPhone is reached only through `computer_use`, never its Mac's shell. Other USB Android phones attached to a computer use `adb` in that computer's authorized shell.

Read [SSH](references/ssh.md) for session lifetime, paths and sandbox limits, and [access](references/access.md) for omitted computers, Full Disk Access and refusal messages.
