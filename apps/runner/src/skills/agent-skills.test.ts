import { cp, lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentTools,
  opensteerAgentSkillNames,
  type OpensteerAgentSkillName,
} from "@opensteer/agent-tools";
import { parseHarnessSkillMetadata, renderHarnessSkillCatalog } from "@opensteer/harness";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgentSkillBundle, planAgentSkills } from "./agent-skills.js";

const bundleDirectory = fileURLToPath(new URL("../../agent-skills", import.meta.url));
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("Runner Agent Skills", () => {
  it("loads exactly the bundled skills named by the Host", async () => {
    const bundle = await loadAgentSkillBundle(bundleDirectory);
    const directories = await readdir(join(bundle.rootPath, "skills"));
    expect(directories.map((name) => `opensteer:${name}`).sort()).toEqual(
      [...opensteerAgentSkillNames].sort(),
    );
    const names = ["opensteer:automations", "opensteer:browser", "opensteer:home-setup"];
    expect(skillNames(bundle, names)).toEqual(names);
    expect(skillNames(bundle, [])).toEqual([]);
    // A newer Home's skill, which this Runner doesn't have, costs the Run nothing else.
    expect(skillNames(bundle, ["opensteer:browser", "opensteer:not-here-yet"])).toEqual([
      "opensteer:browser",
    ]);
    const plan = planAgentSkills(bundle, names);
    const catalog = await renderHarnessSkillCatalog({ skills: plan });
    for (const skill of plan) {
      expect(catalog).toContain(`- ${skill.fullName}:`);
      expect(catalog).toContain(`SKILL.md: ${join(skill.path, "SKILL.md")}`);
    }
    expect(catalog).not.toContain("Metadata unavailable");
  });

  it("names only registry tools in every bundled skill", async () => {
    const bundle = await loadAgentSkillBundle(bundleDirectory);
    // Check the skills' tool names against the actual registry, not their prose.
    const files: string[] = [];
    for (const path of Object.values(bundle.paths)) {
      files.push(await readFile(join(path, "SKILL.md"), "utf8"));
      if (!(await readdir(path)).includes("references")) continue;
      for (const file of await readdir(join(path, "references")))
        if (file.endsWith(".md"))
          files.push(await readFile(join(path, "references", file), "utf8"));
    }
    const runTools = new Set<string>(
      agentTools.filter((tool) => tool.callers.includes("run")).map(({ name }) => name),
    );
    const references = files.flatMap((text) =>
      [
        ...text.matchAll(
          /`((?:access|browser|opensteer|tab|app|person|computer|integration|plugin|saved|chrome|card)_[a-z_]+|(?:send|show)_to_person|ask_person)[`(]/gu,
        ),
      ].map((match) => match[1]!),
    );
    expect(references).toEqual(
      expect.arrayContaining([
        "browser_profile_list",
        "access_request",
        "tab_open",
        "opensteer_plugin_list",
        "opensteer_plugin_publish",
        "show_to_person",
      ]),
    );
    for (const name of new Set(references)) expect(runTools.has(name), name).toBe(true);
  });

  it("coordinates shared edits while leaving task filing to the person and agent", async () => {
    const bundle = await loadAgentSkillBundle(bundleDirectory);
    const code = await readFile(join(bundle.paths["opensteer:code"], "SKILL.md"), "utf8");
    expect(code).toContain("opensteer_task_list");
    expect(code).toContain("git worktree");
    expect(code).toContain("commit their own work");
    expect(code).not.toMatch(/thread\.group\.set|pull request|tick .* off|mark .* done/iu);
  });

  it("routes app UI work to computer_use in the skill catalog and bodies", async () => {
    const bundle = await loadAgentSkillBundle(bundleDirectory);
    const read = (name: OpensteerAgentSkillName) =>
      readFile(join(bundle.paths[name], "SKILL.md"), "utf8");
    const computers = await read("opensteer:computers");
    const computerUse = await read("opensteer:computer-use");
    const plugins = await read("opensteer:plugins");
    const computerMetadata = parseHarnessSkillMetadata(computers, "computers");
    const computerUseMetadata = parseHarnessSkillMetadata(computerUse, "computer-use");
    const integrationMetadata = parseHarnessSkillMetadata(plugins, "plugins");
    expect(computerMetadata.description).toContain(
      "Use Opensteer SSH access for another computer’s files, commands or forwarded ports.",
    );
    expect(computerUseMetadata.description).toBe(
      "Operate desktop app windows and phone screens (Android Agent Phones and Mac-driven iPhones) through computer_use when the task needs their interfaces.",
    );
    for (const metadata of [computerMetadata, computerUseMetadata, integrationMetadata]) {
      expect(Array.from(metadata.description).length).toBeLessThanOrEqual(1_024);
    }
    const catalog = await renderHarnessSkillCatalog({
      skills: planAgentSkills(bundle, opensteerAgentSkillNames),
    });
    for (const metadata of [computerMetadata, computerUseMetadata, integrationMetadata]) {
      expect(catalog).toContain(metadata.description);
    }
    expect(computers).toContain(
      "Use opensteer:computer-use to see or operate Mac app interfaces and phone screens (Android Agent Phones and Mac-driven iPhones).",
    );
    expect(computerUse).toContain(
      "not by reading an app's private data files or using AppleScript, `screencapture`, SSH or synthetic events.",
    );
    expect(plugins).toContain("computer_use");
    const api = await readFile(
      join(bundle.paths["opensteer:computer-use"], "references", "api.md"),
      "utf8",
    );
    expect(api).toContain("`globalThis` persists between `computer_use` calls in this Run.");
    expect(api).toContain(
      "including a resumed task, bind again with `tab()`, `app()` or `phone()` and observe before acting.",
    );
    // A show takes the place of the person's tab whatever they are doing, so it is for when they want it.
    expect(api).toContain("Do it when they asked to see it or it needs them now");
    const signIn = await readFile(
      join(bundle.paths["opensteer:computer-use"], "references", "sign-in.md"),
      "utf8",
    );
    expect(signIn).toContain("never reveal, read back or screenshot a typed saved field");
    expect(signIn).toContain(
      "Delegated tasks can use `saved_login_request` for already-authorized sites.",
    );
  });

  it("tells a publisher how to ask the owner to switch interfaces", async () => {
    const skill = await readFile(join(bundleDirectory, "skills/interface/SKILL.md"), "utf8");
    // Staging never switches; the publisher may request the switch, which the owner confirms.
    for (const term of ["activate: false", "ui.activate", "expectedActiveBuildId", "confirm"])
      expect(skill).toContain(term);
  });

  it("teaches a reminder to tell the person itself", async () => {
    const bundle = await loadAgentSkillBundle(bundleDirectory);
    const automations = await readFile(
      join(bundle.paths["opensteer:automations"], "references", "reminders.md"),
      "utf8",
    );

    expect(automations).toContain("# Reminders and updates for the person");
    // No model runs, so a Stop, a busy task or a usage limit cannot hold a reminder up, and a chat
    // shows it: there, the reply of a turn nobody wrote in reaches nobody.
    expect(automations).toContain(`opensteer tool send_to_person <<'JSON'\n{"message":"Reminder:`);
    expect(automations).not.toContain("toolContractVersion");
    expect(automations).not.toContain("opensteer.callTool");
  });

  it("ships the machine access refusal sentences verbatim", async () => {
    const skill = await readFile(
      join(bundleDirectory, "skills", "computers", "references", "access.md"),
      "utf8",
    );

    expect(skill).toContain("Opensteer does not provide interactive terminals; run a command.");
    expect(skill).toContain("example-mac does not allow commands from other computers.");
    expect(skill).toContain("example-mac does not allow port forwarding from other computers.");
    expect(skill).toContain(
      "Not shared. example-mac shares: /Users/person/Pictures (read-only), /Users/person/Projects (read-write).",
    );
    expect(skill).toContain("Not shared. example-mac shares no folders.");
    expect(skill).toContain("Shared folder /Users/person/Pictures is read-only.");
    expect(skill).toContain(
      "Only shared folders can be changed. example-mac shares: /Users/person/Pictures (read-only), /Users/person/Projects (read-write).",
    );
    expect(skill).toContain("SFTP ~user paths are not supported.");
    expect(skill).toContain("Commands longer than 4096 bytes are refused.");
    expect(skill).toContain("`rsync` and `git` do not, because both run a command on the far side");
    // The helper substitutes the machine's display name as the Deployment
    // knows it, not the alias the caller typed, and the list is not the whole
    // set of sentences the helper can emit.
    expect(skill).toContain(
      "`example-mac` is the computer's name as shown in Opensteer, which is not always the alias you typed",
    );
    expect(skill).toContain("the common refusals are:");
    expect(skill).not.toContain("and the only ones");
    expect(skill).not.toContain("is the alias you used");
    expect(skill).toContain("If `access_request` is listed for this Run");
    expect(skill).toContain(
      "Otherwise return the exact Mac alias and access needed to the delegating task.",
    );
  });

  it("claims no more of machine access than it can keep", async () => {
    const skill = await readFile(
      join(bundleDirectory, "skills", "computers", "references", "ssh.md"),
      "utf8",
    );

    // R5: a process that leaves its tracked group is outside the guarantee, so
    // the skill must not promise that everything it started is terminated, and
    // must not name `setsid` among the things that cannot keep work alive —
    // starting a new process group is precisely how work escapes.
    expect(skill).toContain(
      "Processes that escape their tracked process group — `setsid` and anything else that starts a new one — are outside the termination guarantee",
    );
    expect(skill).toContain("`nohup` and a trailing `&` do not keep work alive.");
    expect(skill).not.toContain("`setsid`, and a trailing `&` do not keep work alive");
    expect(skill).not.toContain("they are terminated with everything else");
    // R9: idle is measured on the session, in either direction, and a silent
    // long command ends at that timeout while still running.
    expect(skill).toContain(
      "Activity is bytes in either direction, a channel opening, or a request on the session — not output alone.",
    );
    expect(skill).toContain(
      "A session with no activity at all for 30 minutes is terminated mid-run, taking a silent command with it.",
    );
    expect(skill).not.toContain("Output is what counts");
    // The verified sandbox matrix, in the two places it is a person's business.
    expect(skill).toContain(
      "On Linux cloud Runners, this Run's sandbox may connect to any local Unix socket while machine access is set up.",
    );
    expect(skill).toContain(
      "On Codex, machine access is only set up in Full access mode, on every kind of Runner.",
    );
    expect(skill).toContain("When the note lists no computers, it says why in one sentence.");
    expect(skill).not.toContain("Codex may offer to escalate");
    // "All files and commands": a copy reaches what a command does, short of what the Windows
    // helper never opens. "Specific folders": the folders bound every copy, and what runs a
    // remote command, scp -O among it, is refused with the commands.
    expect(skill).toContain(
      "Where commands are allowed, `sftp` and `scp` reach every file that account can, except, on Windows, links and network drives that hold no saved folder",
    );
    expect(skill).toContain(
      "Where commands are off, `sftp` and plain `scp` work only inside the shared folders, and `scp -O`, `rsync` and `git` are refused",
    );
    expect(skill).toContain("`~user` paths are refused");
  });

  it("keeps bundled Markdown links and references inside each skill", async () => {
    const bundle = await loadAgentSkillBundle(bundleDirectory);
    for (const name of await readdir(join(bundle.rootPath, "skills"))) {
      const skillPath = join(bundle.rootPath, "skills", name);
      expect((await lstat(skillPath)).isDirectory(), skillPath).toBe(true);
      const entries = await readdir(skillPath);
      const referencePath = join(skillPath, "references");
      if (entries.includes("references")) {
        expect((await lstat(referencePath)).isDirectory(), referencePath).toBe(true);
      }
      const references = entries.includes("references")
        ? (await readdir(referencePath)).filter((name) => name.endsWith(".md"))
        : [];
      const linkedFromSkill = new Set<string>();
      for (const file of ["SKILL.md", ...references.map((name) => join("references", name))]) {
        const source = join(skillPath, file);
        const markdown = await readFile(source, "utf8");
        // Inline links (including images) and reference-style link definitions.
        const links = markdown.matchAll(
          /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^\n]*["'])?\s*\)|^\s*\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gmu,
        );
        for (const match of links) {
          const href = match[1] ?? match[2] ?? match[3] ?? match[4]!;
          if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(href) || isAbsolute(href)) continue;
          const target = resolve(dirname(source), decodeURIComponent(href.split(/[?#]/u)[0]!));
          const within = relative(skillPath, target);
          expect(within, `${source}: ${href}`).not.toBe("");
          expect(isAbsolute(within) || within.split(sep).includes(".."), `${source}: ${href}`).toBe(
            false,
          );
          let current = skillPath;
          for (const component of within.split(sep)) {
            current = join(current, component);
            expect((await lstat(current)).isSymbolicLink(), current).toBe(false);
          }
          expect((await lstat(target)).isFile(), target).toBe(true);
          if (file === "SKILL.md") linkedFromSkill.add(target);
        }
      }
      for (const name of references) {
        expect(linkedFromSkill.has(join(referencePath, name)), name).toBe(true);
      }
    }
  });

  it("rejects malformed metadata in the trusted bundled skills", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-agent-skills-test-"));
    temporaryDirectories.push(directory);
    await cp(bundleDirectory, directory, { recursive: true });
    await writeFile(
      join(directory, "skills", "browser", "SKILL.md"),
      "---\nname: opensteer:browser\ndescription: [\n---\nBody\n",
    );

    await expect(loadAgentSkillBundle(directory)).rejects.toThrow(
      "Agent Skill opensteer:browser has invalid metadata",
    );
  });

  it("rejects a bundle missing one of its skills", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-agent-skills-test-"));
    temporaryDirectories.push(directory);
    await cp(bundleDirectory, directory, { recursive: true });
    await rm(join(directory, "skills", "memory"), { force: true, recursive: true });
    await expect(loadAgentSkillBundle(directory)).rejects.toThrow();
  });
});

function skillNames(...input: Parameters<typeof planAgentSkills>): readonly string[] | undefined {
  return planAgentSkills(...input).map(({ fullName }) => fullName);
}
