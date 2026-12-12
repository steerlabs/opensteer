import { createHash } from "node:crypto";
import { OpensteerError, type UserId } from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { folderSkills } from "apps/skills";
import { skillLoadLimits } from "apps/contracts";
import { z } from "zod";
import type { PluginCaller, PluginInput, PluginJson } from "../engine-protocol.js";
import { PluginHostError } from "./host-error.js";
import { listPages, McpFailure } from "./host-mcp.js";
import { changed, hostVersion, type HostPlugin, type HostTools } from "./host-tools.js";

const missing = () =>
  new OpensteerError({ code: "not_found", message: "This plugin skill or file is unavailable." });
const invalid = () =>
  new OpensteerError({
    code: "bad_request",
    message: "The plugin's skill files are invalid or too large.",
  });
const digest = (content: string) => createHash("sha256").update(content).digest("hex");
const file = z.object({
  uri: z.string(),
  size: z.number().int().nonnegative().max(skillLoadLimits.fileBytes),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});
const page = z.object({
  skills: z.array(
    z.object({
      uri: z.string().regex(/^skill:\/\/.+\/SKILL\.md$/u),
      frontmatter: z.object({
        name: z
          .string()
          .regex(/^[\p{Ll}\p{N}]+(?:-[\p{Ll}\p{N}]+)*$/u)
          .max(64),
        description: z.string().min(1).max(1024),
      }),
      resources: z.array(file).max(skillLoadLimits.files),
    }),
  ),
  nextCursor: z.string().optional(),
});
const content = z.object({ contents: z.tuple([z.object({ uri: z.string(), text: z.string() })]) });
const index = z.object({
  skills: z.array(z.json()),
  unavailableApps: z.array(z.json()).optional(),
});
interface SkillFile {
  path: string;
  size: number;
  digest: string;
  text?: string;
  uri?: string;
}
interface Skill {
  name: string;
  description: string;
  files: SkillFile[];
}

/** Only a file from the same manifest can be read. A client can supply its relative
 * path, never an MCP URI or a filesystem location. */
async function catalog(
  tools: HostTools,
  app: HostPlugin,
  context: PluginCaller,
  signal?: AbortSignal,
) {
  const authorize = async () => {
    await tools.options.authority.assert(context, "skills", app.id);
    await tools.check(app);
  };
  await authorize();
  const source = await tools.options.builds.readSource(app.host.sourceDigest);
  if (!source) throw missing();
  const files = Object.entries(source.files)
    .filter(([path]) => path.startsWith("skills/"))
    .map(([path, content]) => {
      if (typeof content !== "string") throw invalid();
      return { path, content };
    });
  const skills: Skill[] = (await folderSkills({ files })).map((skill) => ({
    ...skill,
    files: skill.files.map(({ path, content }) => ({
      path,
      size: Buffer.byteLength(content),
      digest: "sha256:" + digest(content),
      text: content,
    })),
  }));
  if (app.mcp) {
    const remote = await listPages(async (params) => {
      const response = await tools.mcp(app, "skills/list", params, { signal }, authorize);
      const parsed = page.parse(response);
      return { items: parsed.skills, nextCursor: parsed.nextCursor };
    }).catch((error: unknown) => {
      // skills/list is optional. A plugin without it answers "method not found", which its MCP
      // server sends as an HTTP 4xx that the host reports as the plugin refusing the request.
      if (error instanceof McpFailure && error.code === -32601) return [];
      if (error instanceof PluginHostError && error.kind === "refused") return [];
      throw error;
    });
    for (const skill of remote) {
      const prefix = skill.uri.slice(0, -"SKILL.md".length);
      const paths = new Set<string>();
      const files = skill.resources.map((resource) => {
        if (!resource.uri.startsWith(prefix)) throw invalid();
        const path = decodeURIComponent(resource.uri.slice(prefix.length));
        if (
          paths.has(path) ||
          /[\\\0]/u.test(path) ||
          path.split("/").some((s) => !s || s === "." || s === "..")
        )
          throw invalid();
        paths.add(path);
        return { ...resource, path };
      });
      if (!paths.has("SKILL.md")) throw invalid();
      skills.push({ ...skill.frontmatter, files });
    }
  }
  const all = skills.flatMap((s) => s.files);
  if (
    new Set(skills.map((s) => s.name)).size !== skills.length ||
    all.length > skillLoadLimits.files ||
    all.some((f) => f.size > skillLoadLimits.fileBytes) ||
    all.reduce((sum, f) => sum + f.size, 0) > skillLoadLimits.totalBytes
  )
    throw invalid();
  const revision = digest(
    canonicalJson(
      skills.map((s) => ({ ...s, files: s.files.map(({ path, digest }) => ({ path, digest })) })),
    ),
  );
  const identity = {
    version: hostVersion(app),
    revision,
    app: { id: app.id, slug: app.namespace, name: app.name },
  };
  await authorize();
  return {
    identity,
    skills,
    read: async (file: SkillFile) => {
      if (file.text !== undefined) return file.text;
      const result = await tools.mcp(
        app,
        "resources/read",
        { uri: file.uri },
        { signal, maximumBytes: skillLoadLimits.fileBytes * 6 + 4096 },
        authorize,
      );
      const [resource] = content.parse(result).contents;
      if (
        resource.uri !== file.uri ||
        Buffer.byteLength(resource.text) !== file.size ||
        "sha256:" + digest(resource.text) !== file.digest
      )
        throw changed();
      await authorize();
      return resource.text;
    },
  };
}

/** The skills a plugin's screen lists: its packaged skills and those its MCP server serves. */
export async function hostSkillSummaries(
  tools: HostTools,
  app: HostPlugin,
  context: PluginCaller,
  signal?: AbortSignal,
) {
  const { skills } = await catalog(tools, app, context, signal);
  return skills.map(({ name, description }) => ({ name, description }));
}

export async function hostSkills(
  tools: HostTools,
  owner: UserId,
  context: PluginCaller,
  input: PluginInput<"skills">,
  signal?: AbortSignal,
) {
  const selected = (await tools.plugins(owner)).filter(
    (app) => !input.app || input.app === app.namespace,
  );
  if (!selected.length) return tools.options.service.skills(input, context, signal);
  const { apps, access } = await tools.visible(context, selected);
  const skills: PluginJson[] = [];
  const unavailableApps: PluginJson[] = [];
  if (!input.app && (await tools.hasOtherSources(owner, context))) {
    const legacy = index.parse(await tools.options.service.skills(input, context, signal));
    skills.push(...legacy.skills);
    unavailableApps.push(...(legacy.unavailableApps ?? []));
  }
  const active = apps.filter((a) => access.grants?.[a.id] !== "off");
  if (input.app && !active.length) throw missing();
  for (const app of active) {
    try {
      const result = await catalog(tools, app, context, signal);
      const { identity } = result;
      if (
        (input.revision && input.revision !== identity.revision) ||
        (input.version && input.version !== identity.version)
      )
        throw changed();
      for (const { files, ...skill } of result.skills) {
        const summary = { ...identity, ...skill };
        if (!input.name) skills.push(summary);
        else if (input.name === skill.name) {
          const file = files.find((f) => f.path === (input.file ?? "SKILL.md"));
          if (!file) throw missing();
          return {
            ...summary,
            file: file.path,
            files: files.map((f) => f.path),
            content: await result.read(file),
          };
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (input.app) throw error;
      unavailableApps.push({
        app: app.id,
        name: app.name,
        reason: "Could not read this plugin's skills.",
      });
    }
  }
  if (input.name) throw missing();
  return input.app ? { skills } : { skills, unavailableApps };
}
