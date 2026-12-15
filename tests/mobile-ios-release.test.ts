import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  BUILD_INPUT_PACKAGES,
  IOS_BUNDLE_IDENTIFIER,
  IOS_TRACKS,
  assertSubmitProfileReady,
  buildTag,
  compareVersions,
  easRepublishArgs,
  easUpdateArgs,
  hasBinary,
  parseReleaseTag,
  planRelease,
  readWorkspace,
  releaseEnv,
  releaseInputPaths,
  resolveBuildProfile,
  trackProfile,
  trackRecords,
  updateTag,
  verifyBuiltIosApp,
  workspaceGlobs,
  type EasJson,
  type ReleaseGit,
} from "../scripts/mobile-ios-release.ts";

const root = path.resolve(import.meta.dirname, "..");
const mobileRoot = path.join(root, "apps/mobile");
const projectId = "11111111-1111-4111-8111-111111111111";
const fpA = "a".repeat(40);
const fpB = "b".repeat(40);
const groupA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const groupB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const groupS = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const sha = (n: number) => n.toString(16).padStart(40, "0");
const easJson = JSON.parse(readFileSync(path.join(mobileRoot, "eas.json"), "utf8")) as EasJson;

/** A linear history where commit N is version 0.1.N and every tag points at its version's commit. */
function history(options: {
  readonly head: number;
  readonly tags: readonly string[];
  readonly changed?: (from: number, to: number) => readonly string[];
}): ReleaseGit {
  const number = (ref: string): number => {
    if (ref === "HEAD") return options.head;
    const tag = ref.replace(/^refs\/tags\//u, "");
    const record = parseReleaseTag(tag);
    if (record && options.tags.includes(tag)) return Number(record.version.split(".")[2]);
    if (/^[0-9a-f]{40}$/u.test(ref)) return Number.parseInt(ref, 16);
    throw new Error(`unknown ref ${ref}`);
  };
  return {
    tags: () => options.tags,
    commit: (ref) => sha(number(ref)),
    isAncestor: (a, b) => number(a) <= number(b),
    changedPaths: (from, to, paths) => {
      expect(paths).toEqual(["apps/mobile"]);
      return options.changed?.(number(from), number(to)) ?? ["apps/mobile/src/app.tsx"];
    },
    version: (commit) => `0.1.${number(commit)}`,
    inputPaths: () => ["apps/mobile"],
  };
}

describe("release tags", () => {
  it("round-trips builds and updates, and ignores anything else", () => {
    const build = buildTag("beta", "0.1.7", fpA);
    expect(build).toBe(`mobile-ios-build/beta/0.1.7/${fpA}`);
    expect(parseReleaseTag(build)).toStrictEqual({
      kind: "build",
      tag: build,
      track: "beta",
      version: "0.1.7",
      fingerprint: fpA,
    });
    const update = updateTag("stable", "0.1.7", fpA, groupA.toUpperCase());
    expect(update).toBe(`mobile-ios-update/stable/0.1.7/${fpA}/${groupA}`);
    expect(parseReleaseTag(update)).toMatchObject({ kind: "update", group: groupA });
    for (const other of [
      "v0.1.7",
      `mobile-ios-build/production/0.1.7/${fpA}`,
      `mobile-ios-build/beta/0.1/${fpA}`,
      `mobile-ios-build/beta/0.1.7/xyz`,
      `mobile-ios-update/beta/0.1.7/${fpA}`,
      `mobile-ios-update/beta/0.1.7/${fpA}/not-a-group`,
    ]) {
      expect(parseReleaseTag(other)).toBeNull();
    }
  });

  it("lists a track's records newest version first", () => {
    const tags = [
      updateTag("beta", "0.1.9", fpA, groupA),
      updateTag("beta", "0.1.10", fpB, groupB),
      updateTag("stable", "0.1.11", fpB, groupS),
      buildTag("beta", "0.1.12", fpB),
    ];
    expect(trackRecords(tags, "beta", "update").map((record) => record.version)).toEqual([
      "0.1.10",
      "0.1.9",
    ]);
    expect(compareVersions("0.1.10", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "0.99.99")).toBeGreaterThan(0);
  });

  it("finds a binary only on its own track and fingerprint", () => {
    const tags = [buildTag("beta", "0.1.5", fpA)];
    expect(hasBinary(tags, "beta", fpA)).toBe(true);
    expect(hasBinary(tags, "beta", fpB)).toBe(false);
    expect(hasBinary(tags, "stable", fpA)).toBe(false);
  });
});

describe("planning a release", () => {
  it("ships the first beta from the commit CI passed on", () => {
    expect(
      planRelease({ mode: "auto", sourceSha: sha(3) }, history({ head: 4, tags: [] })),
    ).toStrictEqual({
      kind: "beta",
      sha: sha(3),
      version: "0.1.3",
      forceBuild: false,
      reason: "The first beta",
    });
  });

  it("ships beta when the app changed since the last beta, and skips when nothing it is made of did", () => {
    const tags = [updateTag("beta", "0.1.5", fpA, groupA)];
    expect(
      planRelease({ mode: "auto", sourceSha: sha(8) }, history({ head: 8, tags })),
    ).toMatchObject({
      kind: "beta",
      sha: sha(8),
      version: "0.1.8",
      reason: "Changes since beta 0.1.5",
    });
    expect(
      planRelease(
        { mode: "auto", sourceSha: sha(8) },
        history({ head: 8, tags, changed: () => [] }),
      ),
    ).toStrictEqual({
      kind: "skip",
      reason: "Nothing the iPhone app is built from changed since beta 0.1.5",
    });
  });

  it("measures change from the newest beta update, not from a binary", () => {
    const tags = [buildTag("beta", "0.1.9", fpA), updateTag("beta", "0.1.5", fpA, groupA)];
    const seen: [number, number][] = [];
    planRelease(
      { mode: "auto", sourceSha: sha(10) },
      history({
        head: 10,
        tags,
        changed: (from, to) => {
          seen.push([from, to]);
          return ["apps/mobile/src/app.tsx"];
        },
      }),
    );
    expect(seen).toEqual([[5, 10]]);
  });

  it("skips a commit the newest beta already includes", () => {
    const tags = [updateTag("beta", "0.1.9", fpA, groupA)];
    expect(
      planRelease({ mode: "auto", sourceSha: sha(7) }, history({ head: 9, tags })),
    ).toStrictEqual({
      kind: "skip",
      reason: `Beta 0.1.9 already includes ${sha(7).slice(0, 9)}`,
    });
  });

  it("ships main's newest passed commit when CI finished out of order and its run was replaced", () => {
    const tags = [updateTag("beta", "0.1.5", fpA, groupA)];
    const git = history({ head: 9, tags });
    expect(
      planRelease({ mode: "auto", sourceSha: sha(7), latestPassedSha: sha(8) }, git),
    ).toMatchObject({ kind: "beta", sha: sha(8), version: "0.1.8" });
    // An older or unrelated "latest" never takes the place of the commit CI passed on.
    expect(
      planRelease({ mode: "auto", sourceSha: sha(8), latestPassedSha: sha(7) }, git),
    ).toMatchObject({ kind: "beta", sha: sha(8) });
    expect(
      planRelease({ mode: "auto", sourceSha: sha(8), latestPassedSha: "" }, git),
    ).toMatchObject({ kind: "beta", sha: sha(8) });
    expect(() =>
      planRelease({ mode: "auto", sourceSha: sha(8), latestPassedSha: "main" }, git),
    ).toThrow("40-hex SHA");
  });

  it("refuses an automatic release without the exact commit", () => {
    expect(() => planRelease({ mode: "auto" }, history({ head: 1, tags: [] }))).toThrow(
      "40-hex SHA",
    );
    expect(() =>
      planRelease({ mode: "auto", sourceSha: "main" }, history({ head: 1, tags: [] })),
    ).toThrow("40-hex SHA");
  });

  it("builds beta from main's head on request, even with nothing changed", () => {
    const tags = [updateTag("beta", "0.1.9", fpA, groupA)];
    expect(
      planRelease({ mode: "build-beta" }, history({ head: 9, tags, changed: () => [] })),
    ).toStrictEqual({
      kind: "beta",
      sha: sha(9),
      version: "0.1.9",
      forceBuild: true,
      reason: "Build beta 0.1.9 on request",
    });
  });

  it("promotes the newest beta's exact update group, or the one named, from its own commit", () => {
    const tags = [
      updateTag("beta", "0.1.4", fpA, groupA),
      updateTag("beta", "0.1.6", fpB, groupB),
      buildTag("stable", "0.1.3", fpA),
    ];
    const git = history({ head: 9, tags });
    expect(planRelease({ mode: "promote-stable" }, git)).toStrictEqual({
      kind: "stable",
      sha: sha(6),
      version: "0.1.6",
      fingerprint: fpB,
      group: groupB,
      needsBinary: true,
      reason: "Promote beta 0.1.6, which needs a new App Store build",
    });
    expect(planRelease({ mode: "promote-stable", betaVersion: "0.1.4" }, git)).toStrictEqual({
      kind: "stable",
      sha: sha(4),
      version: "0.1.4",
      fingerprint: fpA,
      group: groupA,
      needsBinary: false,
      reason: "Promote beta 0.1.4",
    });
  });

  it("promotes a beta stable had before, so stable can roll back and forward again", () => {
    // 0.1.6 was promoted, then 0.1.4 to roll back: promoting 0.1.6 again must still happen.
    const tags = [
      updateTag("beta", "0.1.4", fpA, groupA),
      updateTag("beta", "0.1.6", fpA, groupB),
      buildTag("stable", "0.1.4", fpA),
      updateTag("stable", "0.1.6", fpA, groupS),
      updateTag("stable", "0.1.4", fpA, "dddddddd-dddd-4ddd-8ddd-dddddddddddd"),
    ];
    const git = history({ head: 9, tags });
    expect(planRelease({ mode: "promote-stable", betaVersion: "0.1.6" }, git)).toStrictEqual({
      kind: "stable",
      sha: sha(6),
      version: "0.1.6",
      fingerprint: fpA,
      group: groupB,
      needsBinary: false,
      reason: "Promote beta 0.1.6",
    });
    expect(
      planRelease({ mode: "promote-stable", betaVersion: "0.1.6", storeBuild: true }, git),
    ).toMatchObject({ kind: "stable", version: "0.1.6", needsBinary: true });
  });

  it("never promotes a beta that was not published", () => {
    const git = history({ head: 9, tags: [buildTag("beta", "0.1.4", fpA)] });
    expect(() => planRelease({ mode: "promote-stable" }, git)).toThrow("no beta to promote");
    expect(() => planRelease({ mode: "promote-stable", betaVersion: "0.1.4" }, git)).toThrow(
      "Beta 0.1.4 was never published",
    );
    expect(() => planRelease({ mode: "promote-stable", betaVersion: "latest" }, git)).toThrow(
      "X.Y.Z",
    );
  });
});

describe("eas.json", () => {
  it("builds each track from its own profile on its own channel, the same in every other way", () => {
    const beta = trackProfile(easJson, "beta");
    const stable = trackProfile(easJson, "stable");
    expect(IOS_TRACKS).toEqual(["beta", "stable"]);
    expect(beta.channel).toBe("beta");
    expect(stable.channel).toBe("stable");
    // One environment for both tracks: a promotion ships to stable the bundle beta ran.
    expect(stable.env).toStrictEqual(beta.env);
    expect(beta.env).toMatchObject({
      EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "https://accounts.opensteer.com",
      EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: "https://app.opensteer.com",
      EXPO_NO_DOTENV: "1",
    });
    const profiles = easJson.build as Record<string, Record<string, unknown>>;
    // `eas update --environment production` publishes in the environment the builds use.
    expect(profiles["store"]?.["environment"]).toBe("production");
    for (const track of IOS_TRACKS) {
      expect(profiles[track]?.["extends"]).toBe("store");
      expect(Object.keys(profiles[track] ?? {}).sort()).toEqual(["channel", "extends"]);
    }
  });

  it("resolves extends the way EAS does: env merged, the child winning", () => {
    const json: EasJson = {
      build: {
        base: { channel: "x", env: { A: "1", B: "1" } },
        mid: { extends: "base", env: { B: "2" } },
        leaf: { extends: "mid", channel: "leaf", env: { C: "3" } },
        loop: { extends: "loop" },
      },
    };
    expect(resolveBuildProfile(json, "leaf")).toStrictEqual({
      channel: "leaf",
      env: { A: "1", B: "2", C: "3" },
    });
    expect(resolveBuildProfile(json, "mid").channel).toBe("x");
    expect(() => resolveBuildProfile(json, "missing")).toThrow('no build profile "missing"');
    expect(() => resolveBuildProfile(json, "loop")).toThrow("extends too deeply");
    expect(() => trackProfile({ build: { beta: { channel: "production" } } }, "beta")).toThrow(
      'must use channel "beta"',
    );
  });

  it("skips EAS's advisory expo doctor step, whose 30-second timeout crashes the build when it fires", () => {
    // @expo/build-tools kills the timed-out doctor's processes without catching ESRCH, so a slow
    // runner fails the whole build on advice. CI checks dependencies itself.
    expect(trackProfile(easJson, "beta").env["EAS_BUILD_DISABLE_EXPO_DOCTOR_STEP"]).toBe("1");
  });

  it("builds exactly the commit, so nothing uncommitted reaches a store build", () => {
    expect((easJson as { cli?: { requireCommit?: unknown } }).cli?.requireCommit).toBe(true);
  });

  it("needs the App Store Connect app's ID before a runner can upload", () => {
    expect(() => assertSubmitProfileReady({ submit: { beta: { ios: {} } } }, "beta")).toThrow(
      "submit.beta.ios.ascAppId",
    );
    expect(() =>
      assertSubmitProfileReady({ submit: { beta: { ios: { ascAppId: "6741234567" } } } }, "beta"),
    ).not.toThrow();
    for (const track of IOS_TRACKS) expect(easJson.submit?.[track]).toBeDefined();
  });
});

describe("a release's environment", () => {
  const profileEnv = trackProfile(easJson, "beta").env;

  it("comes from the profile and the release alone, and names everything it decided", () => {
    const env = releaseEnv({
      runner: {
        PATH: "/usr/bin",
        EXPO_TOKEN: "token",
        EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: "https://accounts.preview.example",
        EXPO_PUBLIC_OPENSTEER_MOCK: "1",
        EXPO_PUBLIC_OPENSTEER_MOCK_HOST: "1",
        EXPO_UPDATES_FINGERPRINT_OVERRIDE: fpB,
        OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE: "./certs/stale.pem",
        OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: "./google-services.json",
        OPENSTEER_MOBILE_RELEASE_EXPECT: "{}",
      },
      profileEnv,
      projectId,
      version: "0.1.7",
    });
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      EXPO_TOKEN: "token",
      ...profileEnv,
      OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      OPENSTEER_MOBILE_VERSION: "0.1.7",
      CI: "1",
    });
    for (const key of [
      "EXPO_PUBLIC_OPENSTEER_MOCK",
      "EXPO_PUBLIC_OPENSTEER_MOCK_HOST",
      "EXPO_UPDATES_FINGERPRINT_OVERRIDE",
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE",
      "OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE",
    ]) {
      expect(env[key]).toBeUndefined();
    }
    expect(JSON.parse(env.OPENSTEER_MOBILE_RELEASE_EXPECT!)).toStrictEqual({
      ...profileEnv,
      OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      OPENSTEER_MOBILE_VERSION: "0.1.7",
      OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE: null,
      OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: null,
    });
  });

  it("carries the signing certificate it was given", () => {
    const env = releaseEnv({
      runner: {},
      profileEnv,
      projectId,
      version: "0.1.7",
      certificateFile: "./certs/updates-certificate.pem",
    });
    expect(env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE).toBe("./certs/updates-certificate.pem");
    expect(JSON.parse(env.OPENSTEER_MOBILE_RELEASE_EXPECT!)).toMatchObject({
      OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE: "./certs/updates-certificate.pem",
    });
  });

  it("refuses a missing project or a malformed version", () => {
    expect(() => releaseEnv({ runner: {}, profileEnv, projectId: "", version: "0.1.7" })).toThrow(
      "EAS project UUID",
    );
    expect(() => releaseEnv({ runner: {}, profileEnv, projectId, version: "0.1.7-beta" })).toThrow(
      "X.Y.Z",
    );
  });

  // Each evaluates the real app config, as `eas build` and `eas update` do, in its own test.
  const env = releaseEnv({ runner: process.env, profileEnv, projectId, version: "0.1.7" });
  const config = (overrides: Record<string, string>) => {
    const stdout = execFileSync(
      path.join(mobileRoot, "node_modules/.bin/expo"),
      ["config", "--type", "public", "--json"],
      {
        cwd: mobileRoot,
        env: { ...env, ...overrides },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 4_500,
      },
    );
    return JSON.parse(stdout.slice(stdout.indexOf("{"))) as {
      owner: string;
      version: string;
      runtimeVersion: unknown;
      updates: Record<string, unknown>;
    };
  };

  it("is what the app config builds: the commit's version, fingerprinted, with no channel", () => {
    const exp = config({});
    expect(exp.owner).toBe("opensteer");
    expect(exp.version).toBe("0.1.7");
    expect(exp.runtimeVersion).toStrictEqual({ policy: "fingerprint" });
    expect(exp.updates).toMatchObject({ enabled: true, url: `https://u.expo.dev/${projectId}` });
    // The channel is the build's, written into the app by EAS: never part of the config.
    expect(exp.updates["requestHeaders"]).toBeUndefined();
  });

  it.each([
    [
      { EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: "https://app.preview.example" },
      /decided EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN=https:\/\/app\.opensteer\.com/u,
    ],
    [
      { OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: "./x.json" },
      /decided OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE=\(unset\)/u,
    ],
    [{ EXPO_PUBLIC_OPENSTEER_MOCK: "1" }, /refuses EXPO_PUBLIC_OPENSTEER_MOCK/u],
    [{ EXPO_UPDATES_WORKFLOW_OVERRIDE: "generic" }, /refuses EXPO_UPDATES_WORKFLOW_OVERRIDE/u],
  ])("makes the app config refuse an EAS environment that sets %o", (overrides, message) => {
    expect(() => config(overrides)).toThrow(message);
  });

  it("lets EAS Build set the runtime version it resolved and the job's type, as it does to bundle", () => {
    const exp = config({
      EXPO_UPDATES_FINGERPRINT_OVERRIDE: fpB,
      EXPO_UPDATES_WORKFLOW_OVERRIDE: "managed",
    });
    expect(exp.version).toBe("0.1.7");
  });
});

describe("what the iPhone app is built from", () => {
  const workspace = readWorkspace(root);
  const inputs = releaseInputPaths(workspace);

  it("reads the workspace globs", () => {
    expect(
      workspaceGlobs("packages:\n  - apps/*\n  - 'packages/*'\n\ncatalog:\n  react: 1\n"),
    ).toEqual(["apps/*", "packages/*"]);
    expect(workspaceGlobs(readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"))).toContain(
      "packages/*",
    );
  });

  it("covers the app, every workspace package it depends on, and what pins dependencies", () => {
    for (const expected of [
      "apps/mobile",
      "packages/mobile-selectable-text",
      "packages/protocol",
      "packages/client",
      "packages/apple-data",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "patches",
    ]) {
      expect(inputs).toContain(expected);
    }
    // Closed under dependencies: nothing the app depends on is left out.
    const byDir = new Map([...workspace.values()].map((entry) => [entry.dir, entry]));
    for (const dir of inputs) {
      for (const dependency of byDir.get(dir)?.dependencies ?? []) {
        expect(inputs).toContain(workspace.get(dependency)?.dir);
      }
    }
    // Nothing unrelated: a desktop change does not make a beta.
    expect(inputs).not.toContain("apps/desktop");
  });

  it("includes every package the native build and its generators read", () => {
    const plugins = execFileSync("git", ["-C", root, "ls-files", "apps/mobile/plugins"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
    const readers = [
      "apps/mobile/app.config.ts",
      "apps/mobile/fingerprint.config.cjs",
      "scripts/generate-apple-data-contracts.ts",
      ...plugins,
    ];
    const referenced = new Set<string>();
    for (const file of readers) {
      for (const match of readFileSync(path.join(root, file), "utf8").matchAll(
        /(?:\.\.\/)+packages\/([a-z0-9-]+)/gu,
      )) {
        referenced.add(`packages/${match[1]}`);
      }
    }
    expect(referenced).toContain("packages/apple-dictation");
    for (const dir of referenced) expect(inputs).toContain(dir);
    for (const dir of BUILD_INPUT_PACKAGES) expect(inputs).toContain(dir);
    expect(inputs).toContain("scripts/generate-apple-data-contracts.ts");
  });
});

describe("a built app", () => {
  const expected = { fingerprint: fpA, version: "0.1.7", projectId, channel: "beta" };
  const app = {
    fingerprint: `${fpA}\n`,
    expoPlist: {
      EXUpdatesEnabled: true,
      EXUpdatesURL: `https://u.expo.dev/${projectId}`,
      EXUpdatesRequestHeaders: { "expo-channel-name": "beta" },
      EXUpdatesCheckOnLaunch: "ALWAYS",
      EXUpdatesLaunchWaitMs: 0,
      EXUpdatesRuntimeVersion: "file:fingerprint",
    },
    infoPlist: { CFBundleIdentifier: IOS_BUNDLE_IDENTIFIER, CFBundleShortVersionString: "0.1.7" },
  };

  it("ships only when it is exactly what the release computed", () => {
    expect(() => verifyBuiltIosApp(app, expected)).not.toThrow();
    expect(() => verifyBuiltIosApp({ ...app, fingerprint: fpB }, expected)).toThrow(
      "refusing to ship a binary its updates would not reach",
    );
    expect(() =>
      verifyBuiltIosApp(
        {
          ...app,
          expoPlist: {
            ...app.expoPlist,
            EXUpdatesRequestHeaders: { "expo-channel-name": "stable" },
          },
        },
        expected,
      ),
    ).toThrow("expo-channel-name header was stable, expected beta");
    expect(() =>
      verifyBuiltIosApp(
        { ...app, infoPlist: { ...app.infoPlist, CFBundleShortVersionString: "0.1.6" } },
        expected,
      ),
    ).toThrow("version was 0.1.6, expected 0.1.7");
    expect(() =>
      verifyBuiltIosApp(
        { ...app, infoPlist: { ...app.infoPlist, CFBundleIdentifier: "com.opensteer.mobile" } },
        expected,
      ),
    ).toThrow(`expected ${IOS_BUNDLE_IDENTIFIER}`);
  });

  it("tells EAS about the notification extension the config plugin adds, so it is signed", () => {
    const plugin = readFileSync(
      path.join(mobileRoot, "plugins/with-notification-preview.cjs"),
      "utf8",
    );
    const config = readFileSync(path.join(mobileRoot, "app.config.ts"), "utf8");
    const targetName = /const targetName = "([^"]+)"/u.exec(plugin)?.[1];
    const group = /const group = "([^"]+)"/u.exec(plugin)?.[1];
    expect(plugin).toContain("const extensionIdentifier = `${appIdentifier}.NotificationService`");
    expect(targetName).toBeDefined();
    expect(group).toBeDefined();
    expect(config).toContain(`targetName: "${targetName}"`);
    expect(config).toContain("bundleIdentifier: `${iosBundleIdentifier}.NotificationService`");
    expect(config).toContain(`"${group}"`);
  });

  it("matches the bundle ID the app config builds", () => {
    expect(readFileSync(path.join(mobileRoot, "app.config.ts"), "utf8")).toContain(
      `"${IOS_BUNDLE_IDENTIFIER}"`,
    );
  });
});

describe("EAS commands", () => {
  it("publishes beta, and republishes the beta's group unchanged to stable", () => {
    expect(easUpdateArgs({ channel: "beta", message: "beta 0.1.7" })).toStrictEqual([
      "update",
      "--platform",
      "ios",
      "--channel",
      "beta",
      "--environment",
      "production",
      "--message",
      "beta 0.1.7",
      "--json",
      "--non-interactive",
    ]);
    expect(
      easRepublishArgs({
        group: groupA,
        channel: "stable",
        message: "stable 0.1.7",
        privateKeyPath: "/tmp/key.pem",
      }),
    ).toStrictEqual([
      "update:republish",
      "--group",
      groupA,
      "--destination-channel",
      "stable",
      "--platform",
      "ios",
      "--message",
      "stable 0.1.7",
      "--private-key-path",
      "/tmp/key.pem",
      "--json",
      "--non-interactive",
    ]);
  });
});

describe("the workflow", () => {
  const workflow = parseYaml(
    readFileSync(path.join(root, ".github/workflows/mobile-ios-release.yml"), "utf8"),
  ) as {
    jobs: Record<
      string,
      {
        environment?: string;
        permissions?: Record<string, string>;
        steps: { run?: string }[];
      }
    >;
  };
  const script = readFileSync(path.join(root, "scripts/mobile-ios-release.ts"), "utf8");

  it("runs only commands the release script has", () => {
    const commands = Object.values(workflow.jobs)
      .flatMap((job) => job.steps)
      .flatMap((step) => [...(step.run ?? "").matchAll(/mobile-ios-release\.ts ([a-z-]+)/gu)])
      .map((match) => match[1]!);
    expect(new Set(commands)).toEqual(new Set(["plan", "beta", "stable-build", "stable-publish"]));
    // Each is a command the script's usage lists.
    for (const command of commands) expect(script).toContain(`"  ${command} `);
  });

  it("uses current policy for every iPhone upload and OTA, including promotions of old commits", () => {
    for (const job of ["beta", "approve_stable", "stable_build", "stable_publish"]) {
      const runs = workflow.jobs[job]!.steps.map((step) => step.run ?? "").join("\n");
      const gate = runs.indexOf(
        `ci-released-api.mjs --candidate ${job === "beta" ? "ios-testflight" : "ios-app-store"} "$SHA"`,
      );
      expect(gate).toBeGreaterThanOrEqual(0);
      if (job === "approve_stable")
        expect(runs.indexOf("ios-manual-release.mjs")).toBeGreaterThan(gate);
      else {
        expect(runs.indexOf('git checkout --detach "$SHA"')).toBeGreaterThan(gate);
        expect(runs.indexOf("mobile-ios-release.ts")).toBeGreaterThan(gate);
      }
    }
  });

  it("puts stable behind the mobile-stable environment, and gives only the recorder write access", () => {
    expect(workflow.jobs["approve_stable"]?.environment).toBe("mobile-stable");
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name === "record") expect(job.permissions).toEqual({ contents: "write" });
      else expect(job.permissions?.["contents"] ?? "read").toBe("read");
    }
  });

  it("dates every tag it records, so a rollback reads as what stable has now", () => {
    const script = JSON.stringify(workflow.jobs["record"]);
    expect(script).toContain("/git/tags");
    expect(script).toContain(String.raw`sha=\"$object\"`);
  });
});
