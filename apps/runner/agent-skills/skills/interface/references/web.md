# Web and desktop interface

Tell the person what you are preparing before a long build. Keep the design, navigation and interactions specific to their request. Preserve access to Settings → General → Interface, the task review notice and the Home’s recovery controls.

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision` and `platforms.web`. Verify the selection again before publishing. If the revision is unknown, establish the correct source before attempting an update.
2. For a first build, clone `https://github.com/steerlabs/opensteer` into `<Agent home>/ui/opensteer` on the Home computer, then create a custom branch from the Home's revision. Keep the repository and proposed commits for future updates. Never overwrite an existing checkout.
3. For updates, locate the saved source in this repository using `active.review.customRevision` when present. For older builds check the `custom` branch and verify the source. Fetch the new revision. Work in a separate checkout on a new branch from the saved custom commit. Preserve the old branch, unpublished work and other previews. Integrate the new Opensteer revision however fits the customization. Resolve clear conflicts yourself. For missing source, a blocker or a meaningful choice about the design, explain it and use `ask_person` in this task. Continue after the person answers.
4. Edit `apps/web`. From the checkout root set `git update-ref refs/opensteer/upstream <sourceRevision>` to the actual upstream base. Install with `pnpm install --frozen-lockfile`, typecheck with `pnpm --filter @opensteer/web typecheck` and test the changed flows. Commit the proposed source locally on the new branch. Verify a clean working tree.
5. Capture a representative PNG screenshot using sample data on the proposed commit. The web dev app supports `VITE_OPENSTEER_USE_MOCK=true`. Keep mock mode out of the production build. Run `pnpm --filter @opensteer/web build --outDir "$PWD/../web-dist-<unique>" --emptyOutDir` using a fresh output folder in Agent home. Check the generated `opensteer-interface.json` for the right upstream and custom revisions. Never edit the stamp. Add the screenshot as `opensteer-preview.png` at the output root after the build (at most 2 MiB and 16 megapixels).
6. Call `opensteer_command` with `type: "ui.publish"`, `platform: "web"`, that output folder’s Agent home relative `path` and `activate: false`. In an update, publish from that task or its delegate to retain the previous build's connections. Check the draft in `opensteer_state` and tell the person how to review it. A successful or conflict-free build still needs approval.

Keep content-hashed filenames under `assets/` so an open tab can still load chunks after a switch. An applied build is served before sign-in. Keep personal data and credentials out of files and screenshots.

Call a plugin's declared tools with the `plugins.call` RPC (`callPluginTool` in
`packages/client`) and embed a plugin's page with `plugins.page.view`, which returns the path for
an iframe. Both act as the signed-in person. A call answers `{ version, result }`: `result.status`
is `completed` with the tool's `value`, or `refused`, `failed`, `unknown` (it may have taken
effect: read before trying again) or `pending`, with a `reason` (a refusal's `code` too).

An active build confirms the Home’s selection. If the person sees **Standard here**,
**Settings → General → Interface** explains why. A failed version stays in recovery
on this computer until the person retries or the Home selects another version.
Use **View → Interface Settings…** to reach the built-in settings page on desktop.

**View → Use Standard Interface…** changes desktop and web for the Home after confirmation.
**Restore Custom Interface…** opens the saved version for review. If the Home cannot
confirm a switch, retry in Settings when connected. A browser can use `/?safe-mode=1`
for this session and `/?safe-mode=0` to return.

## Let Voice understand a custom page

Keep the shared shell and its call controls. A mounted page can describe itself with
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

Use Opensteer object IDs in visible order. Change `viewKey` whenever an action changes
destination. It stays local. Use short labels safe to share with the agent. Offer only local
navigation. Keep edits in product commands and leave form submission, plugin calls as the
person and approvals to the person's own actions.
