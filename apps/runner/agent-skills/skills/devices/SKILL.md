---
name: devices
description: Connect, use, fix or remove devices on the person's network that can't run Opensteer (TVs, speakers, lights, cameras).
---

# Opensteer Devices

A device that can't run Opensteer is reached from one of the person's computers on its network, through a plugin whose server part runs on that computer and talks to it. The outcome is a published plugin, one tool per action, that the person can use from any task and remove in one place. Its tools appear in `plugin_search` under the plugin's name, such as `tools["office-light"].on`.

- A plugin in `opensteer_plugin_list` may already cover the device: fix that one rather than building another. Its `server.installations` lists each computer it runs on, if several with the `slug` to call. `opensteer_command` `{type:"plugins.server.install",pluginId,deviceId}` adds a copy on another computer when `server.multiple` is true, and moves the server when it is false; a new installation has its own data and secrets.
- This task's computer runs your commands; the other-computers note names the others. A laptop away from home is on another network and can't see the device. Bonjour (`dns-sd -B _services._dns-sd._udp`), the router's device list or the person can give the address.
- Use the device's local protocol, the maker's documented API or a maintained community library. A device only its maker's app controls is used through that app on a phone screen (opensteer:computer-use). Never reverse engineer an app or extract keys from one unless the person asks for it and accepts that the maker may block their account.
- Tell the person before installing tools such as Python on their computer. Test with harmless reads and reversible actions.
- One plugin covers what the person would remove together, such as a stereo pair. Its folder in Agent home holds the server and a skill recording the device's address, model and quirks; pairing credentials and other state go in `PLUGIN_DATA`, which removing the plugin deletes from that computer.
- A code the device shows, such as a TV's pairing code, never goes through chat: a server tool asks the person with MCP elicitation, and the card appears in the task that called the tool. Set the device up in this task rather than a delegated one, so those cards and the person's answers land here.
- Declared secrets are entered by the person in Settings › Plugins.
- Fix a device by repairing its folder and publishing again with the same `pluginId`. Remove it with `opensteer_plugin_remove` only when the person asks; Settings › Plugins removes it too. Once a device is removed, don't keep controlling it through shell access.

Read [device server](references/local-server.md) before writing the server, and [device notes](references/device-notes.md) before connecting an Apple TV, HomePod or WiZ light.
