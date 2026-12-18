import { createRequire } from "node:module";
import { XML, type ConfigPlugin, type ExportedConfig } from "expo/config-plugins";
import { expect, it, vi } from "vitest";
import app from "../app.config.js";

// Loading the build configuration in this test must not regenerate the native contracts.
vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

it("excludes filesDir checkpoints from Android backup and device transfer", async () => {
  const require = createRequire(import.meta.url);
  const plugin = app.plugins?.find(
    (item) => Array.isArray(item) && item[0] === "expo-secure-store",
  );
  if (!Array.isArray(plugin)) throw new Error("Missing Android backup configuration");
  const { default: withSecureStore } = require("expo-secure-store/app.plugin.js") as {
    default: ConfigPlugin<{ configureAndroidBackup: boolean }>;
  };
  const config: ExportedConfig = withSecureStore({ name: app.name, slug: app.slug }, plugin[1]);
  const manifest = config.mods!.android!.manifest!;
  const application = { $: { "android:name": ".MainApplication" } };
  await manifest({
    ...config,
    modRequest: { platform: "android", modName: "manifest" },
    modResults: { manifest: { application: [application] } },
  } as unknown as Parameters<typeof manifest>[0]);
  expect(application.$).toMatchObject({
    "android:fullBackupContent": "@xml/secure_store_backup_rules",
    "android:dataExtractionRules": "@xml/secure_store_data_extraction_rules",
  });
  const rules = (name: string) =>
    XML.readXMLAsync({
      path: require.resolve(`expo-secure-store/android/src/main/res/xml/secure_store_${name}.xml`),
    });
  const onlyPreferences = { include: [{ $: { domain: "sharedpref", path: "." } }] };
  expect(await rules("backup_rules")).toMatchObject({ "full-backup-content": onlyPreferences });
  expect(await rules("data_extraction_rules")).toMatchObject({
    "data-extraction-rules": {
      "cloud-backup": [onlyPreferences],
      "device-transfer": [onlyPreferences],
    },
  });
});
