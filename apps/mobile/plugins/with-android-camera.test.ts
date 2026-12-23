import { createRequire } from "node:module";
import { expect, it } from "vitest";

const { withPhotoCameraOnly } = createRequire(import.meta.url)("./with-android-camera.cjs") as {
  withPhotoCameraOnly(manifest: object): object;
};

it("keeps devices without a camera, and leaves out the barcode model", () => {
  const manifest = {
    $: {},
    "uses-feature": [{ $: { "android:name": "android.hardware.camera" } }],
    application: [{ $: { "android:name": ".MainApplication" } }],
  };
  // Prebuild may run over a manifest it already wrote.
  for (let run = 0; run < 2; run++)
    expect(withPhotoCameraOnly(manifest)).toMatchObject({
      "uses-feature": [
        { $: { "android:name": "android.hardware.camera", "android:required": "false" } },
      ],
      application: [
        {
          "meta-data": [
            {
              $: { "android:name": "com.google.mlkit.vision.DEPENDENCIES", "tools:node": "remove" },
            },
          ],
        },
      ],
    });
});
