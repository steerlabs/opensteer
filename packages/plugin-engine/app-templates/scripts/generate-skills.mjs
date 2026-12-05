/** Regenerate pluginEngine-intro.gen.ts and pluginEngine-skill-digests.gen.ts from pluginEngine/skills/. */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const skillsRoot = resolve(root, "pluginEngine/skills");
const implRoot = resolve(root, "src/implementation");

const stripFrontmatter = (markdown) => {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/u);
  return (match ? markdown.slice(match[0].length) : markdown).trim();
};

const skillPaths = readdirSync(skillsRoot, { recursive: true, encoding: "utf8" })
  .map((entry) => entry.split("\\").join(posix.sep))
  .filter((entry) => entry.endsWith(".md"))
  .sort();

const digests = Object.fromEntries(
  skillPaths.map((entry) => [
    entry,
    createHash("sha256")
      .update(readFileSync(join(skillsRoot, entry), "utf8"))
      .digest("hex"),
  ]),
);

const introBody = stripFrontmatter(readFileSync(join(skillsRoot, "pluginEngine/SKILL.md"), "utf8"));

writeFileSync(
  join(implRoot, "pluginEngine-intro.gen.ts"),
  `/** The body of skills/pluginEngine/SKILL.md, without its frontmatter. MCP servers send it as their instructions. */\nexport const pluginEngineIntro = ${JSON.stringify(introBody)};\n`,
);

writeFileSync(
  join(implRoot, "pluginEngine-skill-digests.gen.ts"),
  `/** SHA-256 of each file the PluginEngine app publishes as a skill, keyed by \`<skill>/<file>\`. */\nexport const pluginEngineSkillDigests: Readonly<Record<string, string>> = ${JSON.stringify(digests, null, 2)};\n`,
);

console.log(`Generated intro and ${skillPaths.length} skill digests.`);
