import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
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
