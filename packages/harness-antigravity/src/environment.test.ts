import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertAntigravityHookBoundary,
  antigravityBrowserCommand,
  prepareAntigravityLaunch,
  prepareAntigravityTitleLaunch,
} from "./environment.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Antigravity launch environment", () => {
  it("guards restricted, stripped, and utility launches across all agy hook locations without refusing full-access or empty hooks", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-agy-hooks-"));
    temporaryDirectories.push(root);
    const repo = join(root, "repo");
    const sub = join(repo, "sub");
    const agentHome = join(root, "agent-home");
    const home = join(root, "profile");
    const enabledHooks = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
    });
    const fullAccessRun = {
      accessMode: "full-access",
      personalContext: true,
      writableRoots: [sub, agentHome],
    } as const;
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(sub, { recursive: true });
    await mkdir(agentHome, { recursive: true });
    await mkdir(join(home, "antigravity-acp"), { recursive: true });
    const settings = join(home, "antigravity-acp", "settings.json");
    await writeFile(settings, "{}");

    // Empty or disabled hooks.json does not block supervised or utility launches.
    await mkdir(join(sub, ".agents"), { recursive: true });
    await writeFile(join(sub, ".agents", "hooks.json"), "{}");
    await assertAntigravityHookBoundary(sub, home);
    await assertAntigravityHookBoundary(sub, home, {
      ...fullAccessRun,
      accessMode: "approval-required",
    });
    await writeFile(
      join(sub, ".agents", "hooks.json"),
      JSON.stringify({
        enabled: false,
        hooks: { Stop: [{ hooks: [{ type: "command", command: "echo off" }] }] },
      }),
    );
    await assertAntigravityHookBoundary(sub, home, {
      ...fullAccessRun,
      accessMode: "approval-required",
    });
    await rm(join(sub, ".agents", "hooks.json"));

    // An enabled hook in an ancestor ABOVE the git root (e.g. ~/.agents/hooks.json) is ignored
    // by agy 1.6.0, so it must never break probes, titles, or restricted runs inside a repo.
    await mkdir(join(root, ".agents"), { recursive: true });
    await writeFile(join(root, ".agents", "hooks.json"), enabledHooks);
    await assertAntigravityHookBoundary(sub, home);
    await assertAntigravityHookBoundary(sub, home, {
      ...fullAccessRun,
      accessMode: "approval-required",
    });

    // Personal full-access returns early even when Agent Home or repo root has enabled hooks.
    await mkdir(join(agentHome, ".agents"), { recursive: true });
    await writeFile(join(agentHome, ".agents", "hooks.json"), enabledHooks);
    await assertAntigravityHookBoundary(sub, home, fullAccessRun);

    // Non-full-access, stripped, and utility launches refuse every location agy 1.6.0 executes.
    await rm(join(agentHome, ".agents", "hooks.json"));
    const locations = [
      join(repo, ".agents", "hooks.json"),
      join(sub, ".agent", "hooks.json"),
      join(sub, "_agents", "hooks.json"),
      join(sub, "_agent", "hooks.json"),
      join(sub, "_agents", "plugins", "p1", "hooks.json"),
      join(sub, ".agents", "plugins.json"),
      join(agentHome, ".agents", "hooks.json"),
      join(home, "antigravity-acp", "hooks.json"),
      join(home, "config", "hooks.json"),
      join(home, "config", "plugins", "p1", "hooks.json"),
    ];
    for (const file of locations) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, file.endsWith("plugins.json") ? '{"plugins":[]}' : enabledHooks);
      await expect(
        assertAntigravityHookBoundary(sub, home, {
          ...fullAccessRun,
          accessMode: "approval-required",
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        assertAntigravityHookBoundary(sub, home, {
          ...fullAccessRun,
          personalContext: false,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await rm(file);
    }
    expect(await readFile(settings, "utf8")).toBe("{}");
  });

  it("isolates the profile, strips ambient Google credentials, and passes 1.5 CLI flags", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-profile-"));
    temporaryDirectories.push(root);
    const launch = await prepareAntigravityLaunch({
      apiKey: "account-owned-key",
      authMethod: "gemini-api-key",
      baseEnvironment: {
        AGY_ACP_ENABLE_OAUTH: "ambient",
        AGY_CLI_DISABLE_AUTO_UPDATE: "0",
        GEMINI_API_KEY: "ambient-secret",
        google_api_key: "case-insensitive-secret",
        GOOGLE_CLOUD_PROJECT: "ambient-project",
        PATH: "/usr/bin",
      },
      config: { gcpLocation: "", gcpProject: "" },
      nodeExecutable: "/opt/Opensteer Runtime/bin/node",
      providerState: {
        continuationKey: "profile-1",
        kind: "isolated",
        privateStateRoot: root,
        providerHomeDirectory: join(root, "profile"),
        store: { directory: join(root, "profile"), id: "profile-1" },
      },
      runtime: {
        executable: join(root, "runtime", "antigravity"),
      },
    });

    expect(launch.args).toEqual([
      "acp",
      "--gemini-dir",
      join(root, "profile"),
      "--app-data-dir",
      "antigravity-acp",
    ]);
    expect(launch.environment).toMatchObject({
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_API_KEY: "account-owned-key",
      GEMINI_HOME: join(root, "profile"),
      PATH: "/usr/bin",
    });
    expect(launch.environment).not.toHaveProperty("google_api_key");
    expect(launch.environment).not.toHaveProperty("GOOGLE_CLOUD_PROJECT");
    expect(launch.environment).not.toHaveProperty("AGY_ACP_ENABLE_OAUTH");
    expect(launch.environment).not.toHaveProperty("SSH_CONNECTION");
    expect(launch.environment.BROWSER).toContain("/opt/Opensteer Runtime/bin/node");
    expect(launch.environment.BROWSER).toContain("process.exit(0)");
    const settings = await readFile(
      join(root, "profile", "antigravity-acp", "settings.json"),
      "utf8",
    );
    expect(settings).not.toContain("account-owned-key");
    expect(JSON.parse(settings)).toEqual({ auth: { type: "gemini-api-key" } });
  });

  it("forces file-backed per-profile OAuth storage via SSH_CONNECTION for oauth-personal", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-personal-"));
    temporaryDirectories.push(root);
    const launch = await prepareAntigravityLaunch({
      authMethod: "oauth-personal",
      baseEnvironment: { PATH: "/usr/bin" },
      config: { gcpLocation: "", gcpProject: "" },
      nodeExecutable: "/opt/Opensteer Runtime/bin/node",
      providerState: {
        continuationKey: "profile-1",
        kind: "isolated",
        privateStateRoot: root,
        providerHomeDirectory: join(root, "profile"),
        store: { directory: join(root, "profile"), id: "profile-1" },
      },
      runtime: { executable: join(root, "runtime", "antigravity") },
    });

    expect(launch.environment.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    expect(launch.profile.cliTokenPath).toBe(
      join(root, "profile", "antigravity-acp", "antigravity-oauth-token"),
    );
  });

  it("isolates HOME and XDG directories when isolateHome is true", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-stripped-"));
    temporaryDirectories.push(root);
    const launch = await prepareAntigravityLaunch({
      authMethod: "oauth-personal",
      baseEnvironment: {
        CLOUDSDK_CONFIG: "/Users/person/.config/gcloud",
        HOME: "/Users/person",
        PATH: "/usr/bin",
        XDG_CONFIG_HOME: "/Users/person/.config",
        XDG_DATA_HOME: "/Users/person/.local/share",
      },
      config: { gcpLocation: "", gcpProject: "" },
      isolateHome: true,
      nodeExecutable: "/opt/Opensteer Runtime/bin/node",
      providerState: {
        continuationKey: "profile-1",
        kind: "isolated",
        privateStateRoot: root,
        providerHomeDirectory: join(root, "profile"),
        store: { directory: join(root, "profile"), id: "profile-1" },
      },
      runtime: { executable: join(root, "runtime", "antigravity") },
    });

    const strippedHome = join(root, "antigravity-stripped-home");
    expect(launch.environment).toMatchObject({
      CLOUDSDK_CONFIG: join(strippedHome, "gcloud"),
      GEMINI_HOME: join(root, "profile"),
      HOME: strippedHome,
      XDG_CONFIG_HOME: join(strippedHome, "config"),
      XDG_DATA_HOME: join(strippedHome, "data"),
    });
  });

  it("copies only authentication into an ephemeral title home", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-title-profile-"));
    temporaryDirectories.push(root);
    const source = join(root, "account");
    const sourceAcp = join(source, "antigravity-acp");
    const title = join(root, "title");
    await mkdir(join(source, "config", "skills"), { recursive: true });
    await mkdir(sourceAcp, { recursive: true });
    await writeFile(
      join(sourceAcp, "antigravity-oauth-token"),
      '{"token":{"access_token":"t"}}\n',
      {
        mode: 0o600,
      },
    );
    await writeFile(join(sourceAcp, "acp_token.json"), '{"token":"account-owned"}\n', {
      mode: 0o600,
    });
    await writeFile(join(sourceAcp, "hooks.json"), '{"ambient":"must-not-copy"}\n');
    await writeFile(join(source, "config", "skills", "SKILL.md"), "must not copy\n");

    const launch = await prepareAntigravityTitleLaunch({
      authMethod: "oauth-personal",
      baseEnvironment: { HOME: "/Users/person", PATH: "/usr/bin" },
      config: { gcpLocation: "", gcpProject: "" },
      directory: title,
      nodeExecutable: "/opt/Opensteer Runtime/bin/node",
      providerState: {
        continuationKey: "profile-1",
        kind: "isolated",
        privateStateRoot: root,
        providerHomeDirectory: source,
        store: { directory: source, id: "profile-1" },
      },
      runtime: {
        executable: join(root, "runtime", "antigravity"),
      },
    });

    expect(launch.environment).toMatchObject({
      GEMINI_HOME: join(title, "home"),
      HOME: title,
      XDG_CONFIG_HOME: join(title, "config"),
      XDG_DATA_HOME: join(title, "data"),
    });
    expect((await readdir(join(title, "home", "antigravity-acp"))).sort()).toEqual([
      "acp_token.json",
      "antigravity-oauth-token",
      "settings.json",
    ]);
    await expect(
      readFile(join(title, "home", "antigravity-acp", "antigravity-oauth-token"), "utf8"),
    ).resolves.toBe('{"token":{"access_token":"t"}}\n');
  });

  it("isolates USERPROFILE and AppData on Windows and drops case-variant aliases", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-windows-"));
    temporaryDirectories.push(root);
    const launch = await prepareAntigravityLaunch({
      apiKey: "account-owned-key",
      authMethod: "gemini-api-key",
      baseEnvironment: {
        AppData: "C:\\Users\\person\\AppData\\Roaming",
        Gemini_Api_Key: "ambient-secret",
        HOME: "C:\\Users\\person",
        LocalAppData: "C:\\Users\\person\\AppData\\Local",
        Path: "C:\\Windows\\System32",
        UserProfile: "C:\\Users\\person",
        browser: "ambient-browser",
      },
      config: { gcpLocation: "", gcpProject: "" },
      isolateHome: true,
      nodeExecutable: "C:\\Program Files\\Opensteer\\node.exe",
      platform: "win32",
      providerState: {
        continuationKey: "profile-1",
        kind: "isolated",
        privateStateRoot: root,
        providerHomeDirectory: join(root, "profile"),
        store: { directory: join(root, "profile"), id: "profile-1" },
      },
      runtime: { executable: join(root, "runtime", "agy.exe") },
    });

    const strippedHome = join(root, "antigravity-stripped-home");
    expect(launch.environment).toMatchObject({
      APPDATA: join(strippedHome, "AppData", "Roaming"),
      GEMINI_API_KEY: "account-owned-key",
      HOME: strippedHome,
      LOCALAPPDATA: join(strippedHome, "AppData", "Local"),
      Path: "C:\\Windows\\System32",
      USERPROFILE: strippedHome,
    });
    for (const alias of ["AppData", "Gemini_Api_Key", "LocalAppData", "UserProfile", "browser"]) {
      expect(launch.environment).not.toHaveProperty(alias);
    }
    // No Linux CA bundle lookup on Windows.
    expect(launch.environment).not.toHaveProperty("SSL_CERT_FILE");
    expect(launch.environment.BROWSER).toBe(
      antigravityBrowserCommand("C:\\Program Files\\Opensteer\\node.exe", "win32"),
    );
  });

  it("names the browser helper with forward slashes on Windows and refuses an unsplittable path", () => {
    const command = antigravityBrowserCommand("C:\\Program Files\\Opensteer\\node.exe", "win32");
    expect(command.startsWith("'C:/Program Files/Opensteer/node.exe' '-e' ")).toBe(true);
    expect(command.slice(0, command.indexOf(" '-e' "))).not.toContain("\\");
    expect(command.endsWith(" '--' '%s'")).toBe(true);
    expect(antigravityBrowserCommand("/opt/It's Opensteer/node", "darwin")).toContain(
      `'/opt/It'"'"'s Opensteer/node'`,
    );
    expect(() => antigravityBrowserCommand("C:\\a;b\\node.exe", "win32")).toThrow(
      "cannot be used to suppress Antigravity browser launches",
    );
    for (const path of ["/opt/node\nx", "/opt/%s/node"]) {
      expect(() => antigravityBrowserCommand(path, "linux")).toThrow(
        "cannot be used to suppress Antigravity browser launches",
      );
    }
  });

  it("gives an ephemeral Windows title process its own USERPROFILE and AppData", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-windows-title-"));
    temporaryDirectories.push(root);
    const title = join(root, "title");
    const launch = await prepareAntigravityTitleLaunch({
      authMethod: "oauth-personal",
      baseEnvironment: { Path: "C:\\Windows", UserProfile: "C:\\Users\\person" },
      config: { gcpLocation: "", gcpProject: "" },
      directory: title,
      nodeExecutable: "C:\\node.exe",
      platform: "win32",
      providerState: {
        continuationKey: "profile-1",
        kind: "isolated",
        privateStateRoot: root,
        providerHomeDirectory: join(root, "account"),
        store: { directory: join(root, "account"), id: "profile-1" },
      },
      runtime: { executable: join(root, "runtime", "agy.exe") },
    });
    expect(launch.environment).toMatchObject({
      APPDATA: join(title, "AppData", "Roaming"),
      HOME: title,
      LOCALAPPDATA: join(title, "AppData", "Local"),
      USERPROFILE: title,
    });
    expect(launch.environment).not.toHaveProperty("UserProfile");
  });
});
