/**
 * Which format a plugin's source is written in, and its files as the plugin host compiles and
 * exports them. A source is new-format when its package.json pins the `apps` framework at major
 * version 2 or higher; anything else is built by the plugin engine as it always was.
 */
import type { Compile } from "@opensteer/plugin-host/protocol";
import type { SandboxFiles } from "../engine-protocol.js";
import { invalidPublication } from "../parts/sandbox-part.js";

type SourceFiles = SandboxFiles["files"];

/** The major version a dependency range starts at, such as 2 for `^2.0.0` or `2.0.0-opensteer.1`. */
function major(range: string): number | undefined {
  const match = /^\s*(?:[~^]|[<>]=?|=)?\s*v?(\d+)(?:[.\s]|$)/u.exec(range);
  return match ? Number(match[1]) : undefined;
}

function manifest(files: SourceFiles): Record<string, unknown> | undefined {
  const file = files.find(({ path }) => path === "package.json");
  if (!file || !("content" in file) || ("encoding" in file && file.encoding === "base64")) return;
  try {
    const parsed: unknown = JSON.parse(file.content);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the source is written for the plugin host: `dependencies.apps` at major 2 or higher. */
export function isHostSource(files: SourceFiles): boolean {
  const dependencies = manifest(files)?.dependencies;
  if (!dependencies || typeof dependencies !== "object") return false;
  const apps = (dependencies as Record<string, unknown>).apps;
  const pinned = typeof apps === "string" ? major(apps) : undefined;
  return pinned !== undefined && pinned >= 2;
}

/** The compile request for a new-format source. Refuses what the plugin host cannot run yet. */
export function hostCompileInput(files: SourceFiles): Compile {
  const record: Compile["files"] = {};
  for (const file of files) {
    if (file.path === "ui" || file.path.startsWith("ui/"))
      throw invalidPublication(
        "A ui/ folder is not supported in this plugin format yet. Publish the page as a pages part beside the plugin.",
      );
    if (!("content" in file))
      throw invalidPublication(`${file.path} could not be read from the plugin's folder.`);
    record[file.path] =
      "encoding" in file ? { encoding: "base64", content: file.content } : file.content;
  }
  const packageJson = manifest(files);
  if (!packageJson) throw invalidPublication("The plugin's package.json could not be read.");
  return { files: record, packageJson: packageJson as Compile["packageJson"] };
}

/** A stored source as the folder it was published from, for export. */
export function hostSourceFiles(source: Compile): SourceFiles {
  return Object.entries(source.files)
    .map(([path, content]) =>
      typeof content === "string"
        ? { path, content }
        : { path, content: content.content, encoding: "base64" as const },
    )
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}
