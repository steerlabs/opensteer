import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { cantOpenText, runsOnName } from "@opensteer/control-plane-protocol";
import { assert, expect, it } from "vitest";
import vercel from "../vercel.json" with { type: "json" };
import site from "../vite.config.js";

it("serves the support address in the app's help tips", () => {
  const { help } = cantOpenText("not-responding", "cloud", { name: runsOnName("cloud", null) });
  const path = help.tips.join(" ").match(/\bopensteer\.com(\/[\w/-]+)/u)?.[1];
  assert.isDefined(path);
  expect(vercel.cleanUrls).toBe(true);

  const redirect = vercel.redirects?.find(({ source }) => source === path);
  if (redirect) expect(redirect).toMatchObject({ destination: "/support", permanent: false });
  const name = (redirect?.destination ?? path).slice(1);
  const file = resolve(import.meta.dirname, "..", name + ".html");
  expect(site.build?.rolldownOptions?.input, path).toMatchObject({ [name]: file });
  expect(existsSync(file)).toBe(true);
});
