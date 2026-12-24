import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

/*
 * What must stop under a modal, such as the camera, hears of one from the app's own `Modal`
 * (`apps/mobile/src/ui/modal.tsx`). React Native's, drawn directly, would cover it unheard.
 */

const source = path.resolve(import.meta.dirname, "../apps/mobile/src");

it("draws React Native's modal in one place only", () => {
  const direct = readdirSync(source, { encoding: "utf8", recursive: true })
    .filter((file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file))
    .filter((file) =>
      /import \{[^}]*\bModal\b[^}]*\} from "react-native"/u.test(
        readFileSync(path.join(source, file), "utf8"),
      ),
    );
  expect(direct).toEqual([path.join("ui", "modal.tsx")]);
});
