# Customizing the mobile interface

The Opensteer phone app runs the Home's active mobile build in place of its own interface. A
build is a JavaScript export of `apps/mobile`: it can change any screen, but no native code.
Native modules, their versions and `app.config.ts` are fixed by the installed app, and the
runtime version pins a build to the exact binaries it was made for.

Run every step on the Home computer, in `<Agent home>`.

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision`.
2. Clone `https://github.com/steerlabs/opensteer` into `<Agent home>/ui/opensteer` (fetch if it
   is already there) and run `git switch -c custom-mobile <sourceRevision>` in the clone.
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
   pnpm --silent --filter @opensteer/mobile exec expo-updates runtimeversion:resolve --platform ios
   pnpm --silent --filter @opensteer/mobile exec expo-updates runtimeversion:resolve --platform android
   ```

   `expoConfig.json` is required: the app reads its config from it while the build runs. Each
   `runtimeversion:resolve` prints JSON; its `runtimeVersion` is that platform's value. Edits
   limited to step 3 leave both equal to the released app's.

5. Call `opensteer_command` with `type: "ui.publish"`, `platform: "mobile"`,
   `path: "ui/mobile-dist"` and `runtimeVersions: { ios: "<value>", android: "<value>" }`.
6. Check `opensteer_state` with `area: "ui"`: the new build is active and `compatible`.

A phone attached to the Home downloads the build in the background and opens it the next time
Opensteer is opened; it never reloads while in use. A phone whose app has another runtime
version keeps the standard interface. A build that crashes before its first screen is set aside:
that launch ends, and the phone opens the standard interface from then on.

After a Home update, rebase the branch onto the new `sourceRevision`, then export, resolve and
publish again.

Use `ui.activate` with `platform: "mobile"` and an older `buildId` to roll back, or
`buildId: null` for the standard interface. The person can also choose **Settings → General →
Interface → Use standard interface** on the phone. Either reaches every phone at its next
launch.
