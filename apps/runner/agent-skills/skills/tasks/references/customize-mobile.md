# Customizing the mobile interface

The Opensteer phone app runs the Home's active mobile build in place of its own interface. A
build is a JavaScript export of `apps/mobile`: it can change any screen, but no native code.
Native modules, their versions and `app.config.ts` are fixed by the installed app, and the
runtime version pins a build to the exact binaries it was made for.

Run every step on the Home computer, in `<Agent home>`.

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision` and
   `platforms.mobile.phoneRuntimeVersions`: per platform, the runtime versions the person's
   phones reported running (most recently seen first), once each has opened Opensteer signed in
   to this Home. A build is made for one runtime per platform; when a platform lists several,
   pick the phone the person means (usually the first) and tell them the others keep the
   standard interface until their app is updated to the same version.
2. Clone `https://github.com/steerlabs/opensteer` into `<Agent home>/ui/opensteer` (fetch if it
   is already there) and run `git switch -c custom-mobile <sourceRevision>` and
   `git update-ref refs/opensteer/upstream <sourceRevision>` in the clone: the export records the
   Opensteer revision your source is based on from that ref.
3. Edit only JavaScript and TypeScript under `apps/mobile` (and the workspace packages it
   imports). Do not add or upgrade a dependency with native code, edit `app.config.ts`, its
   plugins or `apps/mobile/modules`: the build would carry another runtime version and no phone
   would run it.
4. From the clone root, with `OUT="<Agent home>/ui/mobile-dist"` (absolute):

   ```sh
   pnpm install --frozen-lockfile
   rm -rf "$OUT"
   pnpm --filter @opensteer/mobile run export --platform ios --platform android --output-dir "$OUT"
   pnpm --silent --filter @opensteer/mobile exec expo config --type public --json > "$OUT/expoConfig.json"
   ```

   `expoConfig.json` is required: the app reads its config from it while the build runs. The
   export also writes `opensteer-interface.json`, what it was made from, which the Home requires.

5. Call `opensteer_command` with `type: "ui.publish"`, `platform: "mobile"`,
   `path: "ui/mobile-dist"` and `runtimeVersions` set to the `runtimeVersion` you picked for each
   platform in `phoneRuntimeVersions`. Only for a platform no phone has reported yet, use what
   `pnpm --silent --filter @opensteer/mobile exec expo-updates runtimeversion:resolve --platform
<ios|android>` prints in the clone; a released binary can differ from it (an Android build
   with push, for one), and a build for a runtime version no phone runs reaches no phone.
6. Check `opensteer_state` with `area: "ui"`: the new build is active and `compatible`.

A phone attached to the Home downloads the build in the background and opens it the next time
Opensteer is opened; it never reloads while in use. A phone whose app has another runtime
version keeps the standard interface: one build reaches the phones of one app version per
platform. A build that crashes before its first screen is set aside:
that launch ends, and the phone opens the standard interface from then on.

Keep the clone and its `custom-mobile` branch where they are: the Home's updates look for them
there.

## Updating

A Home update leaves the published build as it is; `opensteer_state` shows it `behind` (made from
an earlier source revision than the Home's). When a release stops serving it, or the phones that
reported last run a runtime version the build was not made for (their app was updated from the
store), the Home starts a task to update it; the person can also start one with Update in
Settings, or you with `ui.update`. In an update task:

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision` and
   `phoneRuntimeVersions`.
2. Find the clone at `<Agent home>/ui/opensteer`, branch `custom-mobile`. If it is not there, look
   for it in Agent home.
3. Run `git fetch origin`, `git update-ref refs/opensteer/upstream <sourceRevision>` and
   `git rebase <sourceRevision>` on the branch. Settle conflicts whose answer is clear.
4. Install, typecheck (`pnpm --filter @opensteer/mobile typecheck`) and export as in step 4 above.
   The Home refuses a build made from source it no longer serves: publishing the earlier export
   again does not update it.
5. Publish as in step 5 above, from the update task or a task it delegates to, for the runtime
   versions the person's phones run now: the new build keeps the agent connections behind the one
   it replaces.

When you cannot finish (you cannot find the source, or the export does not pass) or a choice is
the person's (a conflict in a screen they customized), ask them with `ask_person` instead of
guessing or stopping: it reaches them in Needs you. Until you publish, they keep what they have.

A mobile interface uses plugins the same way as the web one: `callPluginTool` (the `plugins.call`
RPC, with the same result) for a plugin's tools and `plugins.page.view` to show its page in a web
view.

Use `ui.activate` with `platform: "mobile"` and an older `buildId` to roll back, or
`buildId: null` for the standard interface. The app asks the Home natively at every launch,
without running the build, so `buildId: null` reaches a phone however its build behaves: the
launch after the one that heard it opens the standard interface. The person can also choose
**Settings → General → Interface → Use standard interface** on the phone, which opens it at
once.
