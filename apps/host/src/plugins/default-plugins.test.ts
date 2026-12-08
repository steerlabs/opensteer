import { readFile } from "node:fs/promises";
import { appsVersion } from "@opensteer/plugin-engine-app-templates";
import { expect, it } from "vitest";
import { shippedPlugin } from "./default-plugins.js";
import { suggestionsDefaultPlugin } from "./default-plugins/suggestions.js";

const source = (path: string) =>
  readFile(new URL(`../../default-plugins/suggestions/${path}`, import.meta.url), "utf8");

it("installs Suggestions from its checked source, declaring the apps release this Host links", async () => {
  expect(suggestionsDefaultPlugin).toEqual({
    key: "suggestions",
    name: "Suggestions",
    description: expect.any(String),
    catalogId: "default:suggestions",
    digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    files: [
      { path: "index.ts", content: await source("index.ts") },
      {
        path: "migrations/0001_suggestions.sql",
        content: await source("migrations/0001_suggestions.sql"),
      },
      {
        path: "package.json",
        content: JSON.stringify(
          {
            name: "opensteer-suggestions",
            private: true,
            type: "module",
            dependencies: { apps: appsVersion },
          },
          null,
          2,
        ),
      },
    ],
  });
  // The digest is of the files themselves: a Host that ships other source has a newer default.
  const [first, ...rest] = suggestionsDefaultPlugin.files;
  const other = shippedPlugin(suggestionsDefaultPlugin, [{ ...first!, path: "other.ts" }, ...rest]);
  expect(other.digest).not.toBe(suggestionsDefaultPlugin.digest);
  expect(shippedPlugin(suggestionsDefaultPlugin, suggestionsDefaultPlugin.files)).toEqual(
    suggestionsDefaultPlugin,
  );
});
