import { createRequire } from "node:module";
import { expect, it } from "vitest";

interface Style {
  $: { name: string };
  item?: { _: string; $: { name: string } }[];
}

const { withNullEditTextBackground } = createRequire(import.meta.url)(
  "./with-android-input-background.cjs",
) as { withNullEditTextBackground(resources: { style?: Style[] }): { style?: Style[] } };

const background = (resources: { style?: Style[] }, name: string) =>
  resources.style
    ?.find((style) => style.$.name === "AppTheme")
    ?.item?.filter((item) => item.$.name === name)
    .map((item) => item._);

it("clears AppCompat's and the framework's EditText background", () => {
  const resources = withNullEditTextBackground({ style: [{ $: { name: "AppTheme" } }] });
  expect(background(resources, "editTextBackground")).toEqual(["@null"]);
  expect(background(resources, "android:editTextBackground")).toEqual(["@null"]);
});

it("replaces React Native's underlined default rather than adding a second entry", () => {
  const resources = withNullEditTextBackground({
    style: [
      {
        $: { name: "AppTheme" },
        item: [{ _: "@drawable/rn_edit_text_material", $: { name: "android:editTextBackground" } }],
      },
    ],
  });
  expect(background(resources, "android:editTextBackground")).toEqual(["@null"]);
});

it("refuses a styles.xml without AppTheme", () => {
  expect(() => withNullEditTextBackground({ style: [] })).toThrow(/AppTheme/u);
});
