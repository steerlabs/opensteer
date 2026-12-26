# Web and desktop interface

Keep the app mounted in `#root`, the startup and consent routes intact and Settings → General → Interface reachable. Files contain no personal data or credentials. A custom build acts as the signed-in owner.

## Build and publish

1. Read `opensteer_state` with `area: "ui"`. The base is the exact Home `sourceRevision`. The saved commit is `platforms.web.active.customRevision`.
2. Keep the source on the main computer in `<Agent home>/ui/opensteer`, cloned from https://github.com/steerlabs/opensteer. Fetch the base if necessary. The Home keeps an automatic merge as `<Agent home>/ui/updates/<commit>.bundle`, and what stopped its build as `<commit>.log` beside it. If the saved commit is missing, fetch its release, then `git fetch ../updates/<commit>.bundle refs/heads/interface`.
3. Work on a separate branch in a separate checkout. Keep uncommitted work intact. Merge the Home revision, resolve conflicts and check the result. Commit and retain the commit in `ui/opensteer`. Ask the person about any missing source or unresolved design choice.
4. From a clean tree, run `pnpm install --frozen-lockfile`, then `OPENSTEER_INTERFACE_BASE=<sourceRevision> pnpm --filter @opensteer/web build --outDir "$PWD/../web-dist-<unique>" --emptyOutDir`. Keep the generated stamp and hashed asset names.
5. Publish the folder relative to Agent home with `ui.publish`, platform `web`, `activate: false` and the source `fromBuildId` when applicable. Ask for the exact switch as described in the skill.

For a quick web trial from a prepared checkout, use `node scripts/try.mjs web <sourceRevision> [fromBuildId]` when present. Send its JSON with `opensteer_command`, then ask for the exact switch. This skips type checking, the extension rebuild and source maps. Keep the output until publication finishes. In a script with the Opensteer CLI environment, `node scripts/try.mjs web` reads the current selection, builds, publishes and requests the switch. The printed back command requests the previous selection. The person confirms each switch.

A custom build draws marks of running work with masks, which fit any background but keep the GPU busy. Once every background you changed has `--solid` beside it (its exact opaque colour, or `initial`), add `--solid-holds: yes;` to `:root` in `apps/web/src/styles/tokens.css`.

## Runtime

Call a plugin's declared tools with the `plugins.call` RPC (`callPluginTool` in
`packages/client`) and embed a plugin's page with `plugins.page.view`, which returns the path for
an iframe. Both act as the signed-in person. A call answers `{ version, result }`: `result.status`
is `completed` with the tool's `value`, or `refused`, `failed`, `unknown` (it may have taken
effect: read before trying again) or `pending`, with a `reason` (a refusal's `code` too).

**View → Use Standard…** works even if the app cannot mount. **Use Custom** returns to the previous selection. In a browser use `/?safe-mode=1` to enter Standard and `/?safe-mode=0` to leave.

## Let Voice understand a custom page

The shared shell and its call controls stay. A mounted page can describe itself with
`useWorkspaceView` from `apps/web/src/components/workspace/workspace-view.tsx`.
Pass `null` while the page is hidden. For example, a list can offer a details panel.

```tsx
useWorkspaceView({
  screen: details ? "custom/details" : "custom/inbox",
  focusedId,
  visibleIds,
  viewKey: selectedId,
  actions: details
    ? {}
    : {
        "custom/details": { label: "Open details", open: () => setDetails(true) },
      },
});
```

`visibleIds` are Opensteer object IDs in visible order. `viewKey` must change whenever an action
changes destination; it stays local. Labels are shared with the agent, so keep them short and safe
to share. Actions offer only local navigation: form submission, plugin calls as the person and
approvals stay the person's own actions.
