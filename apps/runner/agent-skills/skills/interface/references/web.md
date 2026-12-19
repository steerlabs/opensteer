# Web and desktop interface

A build must keep Settings → General → Interface, the task review notice and the Home's recovery controls reachable. An applied build is served before sign-in, so personal data and credentials stay out of its files and screenshot.

## Source

- `opensteer_state` with `area: "ui"` gives the Home's `sourceRevision` and `platforms.web`; check it again right before publishing. A build needs the correct source revision.
- The repository lives at `<Agent home>/ui/opensteer` on the Home computer, cloned from `https://github.com/steerlabs/opensteer` on first use, with a custom branch from the Home's revision. It keeps the commits of every proposal and is needed for future updates; never overwrite an existing checkout.
- An update starts from the saved custom commit (`active.review.customRevision`, or the `custom` branch for older builds), in a separate checkout on a new branch, with the new Opensteer revision integrated. Keep the old branch, unpublished work and other previews. Missing source, a blocker or a meaningful design choice goes to the person with `ask_person` in this task.

## Build

From the checkout root, `git update-ref refs/opensteer/upstream <sourceRevision>` records the actual upstream base. Then `pnpm install --frozen-lockfile`, `pnpm --filter @opensteer/web typecheck`, commit the proposal on its branch with a clean working tree, and build into a fresh folder in Agent home:

```sh
pnpm --filter @opensteer/web build --outDir "$PWD/../web-dist-<unique>" --emptyOutDir
```

- The build writes `opensteer-interface.json` with the upstream and custom revisions; never edit it.
- The output root needs `opensteer-preview.png`, a representative screenshot of the proposed commit with sample data (at most 2 MiB and 16 megapixels). The dev app's `VITE_OPENSTEER_USE_MOCK=true` provides sample data; mock mode stays out of the production build.
- Content-hashed filenames under `assets/` let an open tab still load chunks after a switch.

## Publish

`opensteer_command` with `type: "ui.publish"`, `platform: "web"`, the output folder's Agent home relative `path` and `activate: false`. Publish an update from the task that made the previous build, or its delegate, to keep that build's connections. The draft then appears in `opensteer_state`; even a conflict-free build waits for the person's approval.

## Runtime

Call a plugin's declared tools with the `plugins.call` RPC (`callPluginTool` in
`packages/client`) and embed a plugin's page with `plugins.page.view`, which returns the path for
an iframe. Both act as the signed-in person. A call answers `{ version, result }`: `result.status`
is `completed` with the tool's `value`, or `refused`, `failed`, `unknown` (it may have taken
effect: read before trying again) or `pending`, with a `reason` (a refusal's `code` too).

If the window shows **Standard here**, open **View → Interface Settings…** for the
reason and a local retry. **View → Use Standard Interface…** switches desktop and
web together after confirmation. **Restore Custom Interface…** opens the previous
version for review. Browser recovery is local to the session. Use `/?safe-mode=1`
to enter and `/?safe-mode=0` to leave.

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
