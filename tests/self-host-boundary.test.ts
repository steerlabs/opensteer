import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const managedServices = ["home-provisioner", "hosted-apps"];
const sections = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"];

// The distributed apps and the local Account test harness must build from a public checkout.
// Hosted services consume their public wire packages in a separate build.
it("keeps the self-hosted workspace independent of managed services", () => {
  const manifests = ["package.json"];
  for (const parent of ["apps", "packages", "packages/plugin-engine", "evals"]) {
    for (const child of readdirSync(join(root, parent))) {
      const path = join(parent, child, "package.json");
      if (existsSync(join(root, path))) manifests.push(path);
    }
  }
  const forbidden = managedServices.map((name) => "@opensteer/" + name);
  for (const path of manifests) {
    const manifest = JSON.parse(readFileSync(join(root, path), "utf8"));
    for (const section of sections) {
      for (const dependency of Object.keys(manifest[section] ?? {})) {
        expect(forbidden, path).not.toContain(dependency);
        expect(dependency, path).not.toMatch(/^@opensteer-cloud\//u);
      }
    }
  }
  const containerfile = readFileSync(join(root, "deploy/container/Containerfile"), "utf8");
  for (const name of managedServices) expect(containerfile).not.toContain("apps/" + name + "/");
});
