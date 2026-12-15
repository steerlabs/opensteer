import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import type { ConfigPlugin, ExportedConfig } from "expo/config-plugins";

const plugin = createRequire(import.meta.url)("./with-android-gradle-heap.cjs") as ConfigPlugin;

it("replaces duplicate JVM limits idempotently and leaves other properties and platforms alone", async () => {
  const config: ExportedConfig = plugin(plugin({ name: "Test", slug: "test" }));
  expect(config.mods?.ios).toBeUndefined();
  const other = [
    { type: "comment", value: "Keep this" },
    { type: "property", key: "android.useAndroidX", value: "true" },
  ];
  const previous = { type: "property", key: "org.gradle.jvmargs", value: "-Xmx2048m" };
  const mod = config.mods!.android!.gradleProperties!;
  const result = await mod({
    ...config,
    modRequest: { platform: "android", modName: "gradleProperties" },
    modResults: [previous, ...other, previous],
  } as Parameters<typeof mod>[0]);
  expect(result.modResults).toEqual([
    ...other,
    { type: "property", key: "org.gradle.jvmargs", value: "-Xmx4096m -XX:MaxMetaspaceSize=1024m" },
  ]);
});

it("removes the dev-client scheme from a Play manifest and preserves OAuth redirects", async () => {
  vi.stubEnv("EAS_BUILD_PROFILE", "beta");
  try {
    const config: ExportedConfig = plugin({ name: "Opensteer", slug: "opensteer" });
    const mod = config.mods!.android!.manifest!;
    const callback = { $: { "android:scheme": "com.opensteer.mobile" } };
    const filter = { data: [callback, { $: { "android:scheme": "exp+opensteer" } }] };
    await mod({
      ...config,
      modRequest: { platform: "android", modName: "manifest" },
      modResults: { manifest: { application: [{ activity: [{ "intent-filter": [filter] }] }] } },
    } as unknown as Parameters<typeof mod>[0]);
    expect(filter.data).toEqual([callback]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("annotates removed permissions and API 33 splash style items for release Android Lint", async () => {
  const config: ExportedConfig = plugin(plugin({ name: "Opensteer", slug: "opensteer" }));
  const manifestMod = config.mods!.android!.manifest!;
  const removedCamera = {
    $: { "android:name": "android.permission.CAMERA", "tools:node": "remove" },
  };
  const internet = { $: { "android:name": "android.permission.INTERNET" } };
  const manifest = { "uses-permission": [removedCamera, internet] };
  await manifestMod({
    ...config,
    modRequest: { platform: "android", modName: "manifest" },
    modResults: { manifest },
  } as unknown as Parameters<typeof manifestMod>[0]);
  expect(removedCamera.$).toMatchObject({
    "tools:ignore": "PermissionImpliesUnsupportedChromeOsHardware",
  });
  expect(internet.$).not.toHaveProperty("tools:ignore");

  const stylesMod = config.mods!.android!.styles!;
  const splashBehavior = { $: { name: "android:windowSplashScreenBehavior" }, _: "icon_preferred" };
  const resources = { style: [{ $: { name: "Theme.App.SplashScreen" }, item: [splashBehavior] }] };
  await stylesMod({
    ...config,
    modRequest: { platform: "android", modName: "styles" },
    modResults: { resources },
  } as unknown as Parameters<typeof stylesMod>[0]);
  expect(splashBehavior.$).toMatchObject({ "tools:targetApi": "33" });
});
