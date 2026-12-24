import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { ReleaseGit } from "../scripts/mobile-ios-release.ts";
import { releaseEnv as iosEnv } from "../scripts/mobile-ios-release.ts";
import { parseMobileIosFingerprint as parseFingerprint } from "../scripts/mobile-ios-ota.ts";
import {
  ANDROID_PACKAGE_NAME,
  assertNewVersionCode,
  assertSubmitProfileReady,
  buildTag,
  googleServicesFile,
  hasBinary,
  parseReleaseTag,
  planRelease,
  releaseEnv,
  trackProfile,
  updateArgs,
  updateTag,
  verifyReleaseTargets,
} from "../scripts/mobile-android-release.ts";

const root = path.resolve(import.meta.dirname, "..");
const mobile = path.join(root, "apps/mobile");
const json = JSON.parse(readFileSync(path.join(mobile, "eas.json"), "utf8"));
const fp = "f".repeat(40);
const group = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const projectId = "00000000-0000-4000-8000-000000000000";
const beta = updateTag("beta", "0.1.9", fp, group);
const sha = (n: number) => n.toString(16).padStart(40, "0");

function history(tags: string[] = [beta], changed = true): ReleaseGit {
  return {
    tags: () => tags,
    commit: (ref) => (ref === "HEAD" ? sha(12) : sha(Number(ref.split("/")[4]?.split(".")[2]))),
    isAncestor: (a, b) => a <= b,
    version: (s) => `0.1.${Number.parseInt(s, 16)}`,
    inputPaths: () => ["apps/mobile"],
    changedPaths: (_a, _b, paths) => (changed ? paths : []),
  };
}

describe("Android release planning", () => {
  it("only recognizes immutable Android build and update tags with valid segments", () => {
    expect(beta).toBe(`mobile-android-update/beta/0.1.9/${fp}/${group}`);
    expect(parseReleaseTag(beta)).toMatchObject({
      kind: "update",
      version: "0.1.9",
      track: "beta",
      fingerprint: fp,
      group,
    });
    const build = buildTag("stable", "0.1.10", 100, fp);
    expect(build).toBe(`mobile-android-build/stable/0.1.10/100/${fp}`);
    expect(parseReleaseTag(build)).toMatchObject({ kind: "build", versionCode: 100 });
    const legacy = `mobile-android-build/stable/0.1.10/${fp}`;
    expect(parseReleaseTag(legacy)).toMatchObject({ kind: "build", versionCode: null });
    expect(hasBinary([legacy], "stable", fp)).toBe(false);
    expect(hasBinary([build], "stable", fp)).toBe(true);
    expect(hasBinary([build], "beta", fp)).toBe(false);
    expect(hasBinary([build], "stable", "b".repeat(40))).toBe(false);
    for (const invalid of [
      beta.replace("android", "ios"),
      beta.replace(group, "bad"),
      beta.replace("beta", "internal"),
      beta.replace("0.1.9", "0.1.09"),
      beta.replace(fp, "1234"),
      ...["", "0", "-1", "001", "1e3", "2100000001"].map((code) =>
        build.replace("/100/", `/${code}/`),
      ),
      build + "/",
      beta + "/more",
    ]) {
      expect(parseReleaseTag(invalid)).toBeNull();
    }
  });
  it.each(["beta", "stable"] as const)(
    "requires a new %s AAB for a native A -> B -> A rollback",
    (track) => {
      const a = "a".repeat(40);
      const b = "b".repeat(40);
      const otherCode = track === "beta" ? 99 : 102;
      const tags = [
        buildTag(track, "0.1.10", 101, b),
        buildTag(track, "0.1.9", 100, a),
        buildTag(track === "beta" ? "stable" : "beta", "0.1.11", otherCode, a),
        updateTag("beta", "0.1.9", a, group),
      ];
      expect(hasBinary(tags, track, a)).toBe(false);
      expect(hasBinary(tags, track, b)).toBe(true);
      const promote = () =>
        planRelease({ mode: "promote-stable", betaVersion: "0.1.9" }, history(tags));
      if (track === "stable") expect(promote()).toMatchObject({ needsBinary: true });
      for (const stale of track === "beta" ? [98, 99, 100, 101] : [99, 101, 102])
        expect(() => assertNewVersionCode(tags, stale)).toThrow("versionCode");
      assertNewVersionCode(tags, 103);
      tags.push(buildTag(track, "0.1.9", 103, a));
      expect(hasBinary(tags, track, a)).toBe(true);
      expect(hasBinary(tags, track, b)).toBe(false);
      if (track === "stable") expect(promote()).toMatchObject({ needsBinary: false });
    },
  );
  it("requires a fresh beta AAB above a newer production build", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    // Internal testers on Play receive the highest versionCode across internal and production.
    // Once production ships 104 (whether runtime B or runtime A on the stable channel), beta
    // 103 is superseded and beta cannot resume OTA-only until a beta AAB > 104 ships.
    for (const stableFp of [b, a]) {
      const tags = [
        buildTag("beta", "0.1.9", 103, a),
        updateTag("beta", "0.1.9", a, group),
        buildTag("stable", "0.1.8", 104, stableFp),
      ];
      expect(hasBinary(tags, "beta", a)).toBe(false);
      expect(hasBinary(tags, "beta", b)).toBe(false);
      expect(hasBinary(tags, "stable", stableFp)).toBe(true);
      expect(planRelease({ mode: "auto", sourceSha: sha(10) }, history(tags, false))).toEqual({
        kind: "beta",
        version: "0.1.10",
        sha: sha(10),
        forceBuild: false,
      });
      tags.push(buildTag("beta", "0.1.10", 105, a));
      expect(hasBinary(tags, "beta", a)).toBe(true);
      // Production users never receive internal beta builds, so stable keeps serving 104.
      expect(hasBinary(tags, "stable", stableFp)).toBe(true);
      expect(planRelease({ mode: "auto", sourceSha: sha(10) }, history(tags, false))).toMatchObject(
        { kind: "skip" },
      );
    }
    // Duplicate versionCode collision across tracks fails closed for beta.
    const collided = [buildTag("beta", "0.1.9", 104, a), buildTag("stable", "0.1.8", 104, a)];
    expect(hasBinary(collided, "beta", a)).toBe(false);
    expect(hasBinary(collided, "stable", a)).toBe(true);
  });
  it("breaks versionCode ties by numeric release version", () => {
    const tags = [
      buildTag("beta", "0.1.9", 123, fp),
      buildTag("beta", "0.1.10", 123, "b".repeat(40)),
    ];
    expect(hasBinary(tags, "beta", fp)).toBe(false);
    expect(hasBinary(tags.reverse(), "beta", fp)).toBe(false);
  });
  it("coalesces passed main commits, skips unchanged pushes, and never skips after a failed OTA drifted the beta binary", () => {
    const betaBuild = buildTag("beta", "0.1.9", 100, fp);
    const input = { mode: "auto", sourceSha: sha(10) };
    expect(planRelease({ ...input, latestPassedSha: sha(11) }, history([betaBuild, beta]))).toEqual(
      {
        kind: "beta",
        version: "0.1.11",
        sha: sha(11),
        forceBuild: false,
      },
    );
    expect(
      planRelease({ ...input, latestPassedSha: sha(8) }, history([betaBuild, beta])),
    ).toMatchObject({
      sha: sha(10),
    });
    expect(planRelease(input, history([], false))).toMatchObject({ kind: "beta" });
    expect(planRelease(input, history([betaBuild, beta], false))).toMatchObject({ kind: "skip" });
    // Partial failure: A (build 100 + OTA), B (build 101 succeeds, OTA fails), then C reverts
    // back to A with an empty diff against A. `planRelease` must NOT skip because B is serving.
    const failedB = buildTag("beta", "0.1.10", 101, "b".repeat(40));
    expect(
      planRelease({ mode: "auto", sourceSha: sha(11) }, history([betaBuild, beta, failedB], false)),
    ).toEqual({
      kind: "beta",
      version: "0.1.11",
      sha: sha(11),
      forceBuild: false,
    });
    // Even re-running A directly after B's binary landed must rebuild and publish A.
    expect(
      planRelease({ mode: "auto", sourceSha: sha(9) }, history([betaBuild, beta, failedB], false)),
    ).toEqual({
      kind: "beta",
      version: "0.1.9",
      sha: sha(9),
      forceBuild: false,
    });
    // Without any verified versioned beta binary (legacy bootstrap), don't skip unchanged inputs.
    expect(planRelease(input, history([beta], false))).toMatchObject({ kind: "beta" });
    // A strictly older commit finishing late still skips.
    expect(
      planRelease({ ...input, sourceSha: sha(8) }, history([betaBuild, beta, failedB])),
    ).toMatchObject({ kind: "skip" });
    expect(() => planRelease({ mode: "auto", sourceSha: "main" }, history())).toThrow("SHA");
    expect(() => planRelease({ mode: "auto", sourceSha: sha(13) }, history())).toThrow(
      "outside main",
    );
    expect(planRelease({ mode: "build-beta" }, history())).toMatchObject({
      kind: "beta",
      sha: sha(12),
      forceBuild: true,
    });
    for (const mode of ["build-aab", "build-stable-aab"])
      expect(planRelease({ mode }, history())).toEqual({
        kind: mode,
        sha: sha(12),
        version: "0.1.12",
      });
  });
  it("promotes the exact tested beta and rebuilds only for a missing runtime or explicit request", () => {
    const input = { mode: "promote-stable" };
    const tags = [
      beta,
      buildTag("beta", "0.1.9", 10, fp),
      updateTag("beta", "0.1.10", "a".repeat(40), group),
    ];
    expect(planRelease(input, history(tags))).toMatchObject({
      kind: "stable",
      version: "0.1.10",
      needsBinary: true,
    });
    const rollback = { ...input, betaVersion: "0.1.9" };
    expect(planRelease(rollback, history(tags))).toMatchObject({
      sha: sha(9),
      fingerprint: fp,
      group,
      needsBinary: true,
    });
    tags.push(buildTag("stable", "0.1.8", 9, fp));
    expect(planRelease(rollback, history(tags))).toMatchObject({ group, needsBinary: false });
    expect(planRelease({ ...rollback, storeBuild: true }, history(tags))).toMatchObject({
      needsBinary: true,
    });
    expect(() => planRelease({ ...input, betaVersion: "0.1.7" }, history(tags))).toThrow(
      "No matching",
    );
    tags.push(updateTag("beta", "0.1.9", fp, group.replaceAll("a", "b")));
    expect(() => planRelease(rollback, history(tags))).toThrow("Multiple");
    expect(planRelease({ ...rollback, betaGroup: group }, history(tags))).toMatchObject({ group });
  });
  it("targets Android exclusively on the verified branch and only republishes on stable", () => {
    const betaArgs = updateArgs({ track: "beta", branch: "beta-branch", message: "new" });
    expect(betaArgs).toEqual([
      "update",
      "--environment",
      "production",
      "--branch",
      "beta-branch",
      "--platform",
      "android",
      "--message",
      "new",
      "--json",
      "--non-interactive",
    ]);
    expect(
      updateArgs({
        track: "stable",
        branch: "stable-branch",
        group,
        message: "tested",
        privateKeyPath: "/private.pem",
      }),
    ).toEqual([
      "update:republish",
      "--group",
      group,
      "--destination-branch",
      "stable-branch",
      "--platform",
      "android",
      "--message",
      "tested",
      "--private-key-path",
      "/private.pem",
      "--json",
      "--non-interactive",
    ]);
    expect(() =>
      updateArgs({ track: "stable", branch: "stable-branch", message: "missing" }),
    ).toThrow("tested beta");
    expect(() => updateArgs({ track: "beta", branch: "   ", message: "blank" })).toThrow("branch");
  });
});

describe("EAS release preflight", () => {
  const channel = (name: string) => ({
    name,
    isPaused: false,
    branchMapping: JSON.stringify({
      version: 0,
      data: [{ branchId: name + "-id", branchMappingLogic: "true" }],
    }),
    updateBranches: [{ id: name + "-id", name: name + "-branch" }],
  });
  const betaChannel = channel("beta");
  const stableChannel = channel("stable");
  const source = { platform: "android", runtimeVersion: fp, branch: "beta-branch", group };
  function fixture(stable: unknown = stableChannel, updates: unknown = [source]) {
    const calls: string[][] = [];
    const eas = (args: string[]) => {
      calls.push(args);
      if (args[0] === "channel:view")
        return JSON.stringify({ currentPage: args[1] === "beta" ? betaChannel : stable });
      if (args[0] === "update:view") return JSON.stringify(updates);
      throw new Error("Unexpected EAS mutation");
    };
    return { calls, eas };
  }

  it.each(["beta", "stable"] as const)(
    "checks both live routes before %s, returns the verified target branch, and checks the exact group for promotion",
    (track) => {
      const { calls, eas } = fixture();
      const targets = verifyReleaseTargets(eas, track, fp, track === "stable" ? group : undefined);
      expect(targets).toEqual({
        beta: { id: "beta-id", name: "beta-branch" },
        stable: { id: "stable-id", name: "stable-branch" },
        target:
          track === "beta"
            ? { id: "beta-id", name: "beta-branch" }
            : { id: "stable-id", name: "stable-branch" },
      });
      expect(calls).toEqual([
        ["channel:view", "beta", "--json", "--non-interactive"],
        ["channel:view", "stable", "--json", "--non-interactive"],
        ...(track === "stable" ? [["update:view", group, "--json"]] : []),
      ]);
    },
  );
  it.each(["beta", "stable"] as const)(
    "rejects shared, paused, missing and ambiguous branches before %s",
    (track) => {
      const rule = { branchId: "stable-id", branchMappingLogic: "true" };
      for (const bad of [
        null,
        {},
        betaChannel,
        { ...stableChannel, isPaused: true },
        { ...betaChannel, name: "stable" },
        { ...stableChannel, updateBranches: [{ id: "stable-id", name: "beta-branch" }] },
        { ...stableChannel, updateBranches: [] },
        {
          ...stableChannel,
          updateBranches: [...stableChannel.updateBranches, ...betaChannel.updateBranches],
        },
        { ...stableChannel, branchMapping: "{" },
        { ...stableChannel, branchMapping: JSON.stringify({ version: 1, data: [rule] }) },
        ...[
          [],
          [rule, rule],
          [{ ...rule, branchMappingLogic: "false" }],
          [{ ...rule, branchId: "other" }],
        ].map((data) => ({
          ...stableChannel,
          branchMapping: JSON.stringify({ version: 0, data }),
        })),
      ]) {
        const { calls, eas } = fixture(bad);
        expect(() => verifyReleaseTargets(eas, track, fp, group)).toThrow();
        expect(calls).toHaveLength(2);
      }
    },
  );
  it("rejects a different group, runtime, platform, branch, rollback or mixed group before a stable build", () => {
    for (const updates of [
      [],
      [source, source],
      [{ ...source, platform: "ios" }],
      [{ ...source, runtimeVersion: "b".repeat(40) }],
      [{ ...source, group: group.replaceAll("a", "b") }],
      [{ ...source, branch: "stable-branch" }],
      [{ ...source, isRollBackToEmbedded: true }],
    ]) {
      const { eas } = fixture(stableChannel, updates);
      expect(() => verifyReleaseTargets(eas, "stable", fp, group)).toThrow();
    }
    expect(() => verifyReleaseTargets(fixture().eas, "stable", fp)).toThrow("tested beta");
  });
});

describe("release inputs", () => {
  const profileEnv = trackProfile(json, "beta").env;
  const inputs = { profileEnv, projectId, version: "0.1.42" };
  it("keeps ARM ABI selection scoped to Android and enforces the Play submission targets", () => {
    expect(trackProfile(json, "stable").env).toEqual(profileEnv);
    expect(profileEnv.ORG_GRADLE_PROJECT_reactNativeArchitectures).toBe("armeabi-v7a,arm64-v8a");
    expect(json.build.store.env).not.toHaveProperty("ORG_GRADLE_PROJECT_reactNativeArchitectures");
    for (const t of ["beta", "stable"] as const) assertSubmitProfileReady(json, t);
    const changed = structuredClone(json);
    changed.submit.beta.android.track = "production";
    changed.build.stable.channel = "beta";
    expect(() => assertSubmitProfileReady(changed, "beta")).toThrow("internal");
    expect(() => trackProfile(changed, "stable")).toThrow("channel");
  });
  it("clears runner overrides and pins every build decision including absent Firebase", () => {
    const runner = {
      OPENSTEER_MOBILE_RELEASE_EXPECT: "{}",
      EXPO_PUBLIC_OPENSTEER_MOCK: "1",
      EXPO_PUBLIC_OPENSTEER_MOCK_SAMPLE: "1",
      EXPO_UPDATES_FINGERPRINT_OVERRIDE: "bad",
      SKIP_BUNDLING: "1",
    };
    const env = releaseEnv({ ...inputs, runner });
    for (const key of Object.keys(runner).slice(1)) expect(env[key]).toBeUndefined();
    expect(JSON.parse(env.OPENSTEER_MOBILE_RELEASE_EXPECT!)).toEqual({
      ...profileEnv,
      OPENSTEER_MOBILE_PLATFORM: "android",
      OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      OPENSTEER_MOBILE_VERSION: "0.1.42",
      OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: null,
      OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE: null,
    });
    expect(() => releaseEnv({ ...inputs, runner, projectId: "invalid" })).toThrow("UUID");
  });
  it("validates Firebase credentials for the exact Android application and pins the absolute file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "test-fcm-"));
    try {
      const file = path.join(dir, "google-services.json");
      const key = "OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE";
      expect(() => googleServicesFile(file)).toThrow(key);
      writeFileSync(file, "{invalid");
      expect(() => googleServicesFile(file)).toThrow(key);
      for (const name of ["com.other", ANDROID_PACKAGE_NAME]) {
        writeFileSync(
          file,
          JSON.stringify({
            project_info: { project_number: "10", project_id: "example" },
            client: [
              {
                client_info: {
                  android_client_info: { package_name: name },
                  mobilesdk_app_id: "app",
                },
                api_key: [{ current_key: "test" }],
              },
            ],
          }),
        );
        if (name !== ANDROID_PACKAGE_NAME) expect(() => googleServicesFile(file)).toThrow(key);
      }
      const env = releaseEnv({ ...inputs, runner: { [key]: file } });
      expect(env[key]).toBe(file);
      expect(JSON.parse(env.OPENSTEER_MOBILE_RELEASE_EXPECT!)[key]).toBe(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the real Expo app config rejects ABI and Firebase overrides before building", () => {
    const env = releaseEnv({ ...inputs, runner: process.env });
    for (const key of [
      "ORG_GRADLE_PROJECT_reactNativeArchitectures",
      "OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE",
    ]) {
      expect(() =>
        execFileSync(process.execPath, ["app.config.ts"], {
          cwd: mobile,
          env: { ...env, [key]: "changed" },
          stdio: "pipe",
        }),
      ).toThrow(`This release decided ${key}`);
    }
  });
  it("only the recorder has write access and stable cannot bypass approval", () => {
    const workflow = parse(
      readFileSync(path.join(root, ".github/workflows/mobile-android-release.yml"), "utf8"),
    );
    expect(workflow.permissions.contents).toBe("read");
    expect(workflow.jobs.approve_stable.environment).toBe("mobile-stable");
    expect(workflow.jobs.release.needs).toContain("approve_stable");
    const steps = workflow.jobs.release.steps;
    expect(steps[0].with).toMatchObject({ ref: "main", "fetch-depth": 0 });
    const select = steps.findIndex((step: { run?: string }) =>
      step.run?.includes('git checkout --detach "$SHA"'),
    );
    expect(select).toBeGreaterThan(0);
    expect(select).toBeLessThan(steps.findIndex((step: { id?: string }) => step.id === "ship"));
    expect(steps[select].run).toMatch(
      /if \[\[ "\$TRACK" != build-aab && "\$TRACK" != build-stable-aab \]\]; then\s+node .*ci-released-api.mjs --candidate "android-\$TRACK" "\$SHA"\s+fi\s+git checkout/u,
    );
    expect(workflow.jobs.release.if).toContain("needs.approve_stable.result == 'success'");
    expect(
      Object.entries(workflow.jobs as Record<string, { permissions?: { contents?: string } }>)
        .filter(([, job]) => job.permissions?.contents === "write")
        .map(([name]) => name),
    ).toEqual(["record"]);
    expect(workflow.jobs.record.if).toContain("always()");
    const recorder = workflow.jobs.record.steps.at(-1).run;
    expect(recorder).toContain('gh api "repos/$REPO/git/ref/mobile-releases/$tag"');
    expect(recorder).toContain('gh api "repos/$REPO/git/ref/tags/$tag"');
    expect(recorder).toContain('gh api "repos/$REPO/git/tags"');
    expect(recorder).toContain('-f object="$SHA" -f type=commit');
    expect(recorder).toContain('-f ref="refs/mobile-releases/$tag" -f sha="$object"');
    for (const jobName of ["plan", "release"] as const) {
      const jobSteps = workflow.jobs[jobName].steps as Array<{ run?: string }>;
      const fetchIndex = jobSteps.findIndex((step) =>
        step.run?.includes(
          "git fetch --no-tags --no-prune origin '+refs/mobile-releases/mobile-*:refs/tags/mobile-*'",
        ),
      );
      expect(fetchIndex).toBeGreaterThan(0);
      const scriptIndex = jobSteps.findIndex(
        (step) =>
          step.run?.includes("scripts/mobile-android-release.ts") ||
          step.run?.includes('git checkout --detach "$SHA"'),
      );
      expect(fetchIndex).toBeLessThan(scriptIndex);
    }
    expect(
      workflow.jobs.release.steps.find((step: { id?: string }) => step.id === "ship").env
        .ANDROID_UPLOAD_CERT_SHA256,
    ).toBe("${{ secrets.ANDROID_UPLOAD_CERT_SHA256 }}");
    for (const action of ["build-aab", "build-stable-aab"]) {
      expect(workflow.on.workflow_dispatch.inputs.action.options).toContain(action);
      expect(workflow.jobs.release.if).toContain(`needs.plan.outputs.track == '${action}'`);
      expect(workflow.jobs.record.if).not.toContain(action);
    }
    expect(
      workflow.jobs.release.steps.some(
        (step: { uses?: string }) =>
          step.uses === "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
      ),
    ).toBe(true);
  });
});

it("keeps Android-only plugin files and settings in the Android runtime alone", () => {
  const script = `
    const config = require("./fingerprint.config.cjs");
    const plugins = ["./plugins/with-voice.cjs", "./plugins/with-android-gradle-heap.cjs",
      ["./plugins/with-android-voice-audio.cjs", {}]];
    const transformed = config.fileHookTransform({ type: "contents", id: "expoConfig" },
      JSON.stringify({plugins}));
    console.log(JSON.stringify({plugins:JSON.parse(transformed).plugins,ignore:config.ignorePaths}));
  `;
  const inspect = (
    profile: Record<string, string>,
    args: string[] = [],
    env: NodeJS.ProcessEnv = {},
  ) =>
    JSON.parse(
      execFileSync(process.execPath, ["-e", script, "--", ...args], {
        cwd: mobile,
        encoding: "utf8",
        env: { OPENSTEER_MOBILE_RELEASE_EXPECT: JSON.stringify(profile), ...env },
      }),
    );
  const android = inspect(trackProfile(json, "beta").env);
  expect(android.plugins).toHaveLength(3);
  expect(android.ignore).not.toContain("plugins/with-android-*.cjs");
  const ios = inspect(json.build.store.env);
  expect(ios.plugins).toEqual(["./plugins/with-voice.cjs"]);
  expect(ios.ignore).toContain("plugins/with-android-*.cjs");
  expect(android.ignore).toContain("modules/*/android/src/test/**/*");
  expect(android.ignore).toContain("modules/*/android/src/androidTest/**/*");
  for (const [platform, expected, opposite] of [
    ["ios", ios, trackProfile(json, "beta").env],
    ["android", android, json.build.store.env],
  ] as const) {
    for (const args of [["--platform", platform], [`--platform=${platform}`], ["-p", platform]])
      expect(inspect(opposite, args)).toEqual(expected);
    for (const key of ["OPENSTEER_MOBILE_PLATFORM", "EAS_BUILD_PLATFORM"])
      expect(inspect(opposite, [], { [key]: platform })).toEqual(expected);
  }
});

function fingerprintFixture(platform: "ios" | "android") {
  // Keep the working tree untouched and isolate files regenerated by concurrent iOS tests
  // (`packages/apple-data/.../tools.json` and `modules/iphone-apps/.../IphoneFeatureTools.generated.swift`).
  const dir = mkdtempSync(path.join(tmpdir(), "opensteer-fingerprint-"));
  const project = path.join(dir, "apps/mobile");
  try {
    mkdirSync(path.join(dir, "packages"), { recursive: true });
    mkdirSync(path.join(dir, "scripts"), { recursive: true });
    mkdirSync(path.join(project, "plugins"), { recursive: true });
    mkdirSync(path.join(project, "modules"), { recursive: true });
    mkdirSync(path.join(project, "node_modules/@opensteer"), { recursive: true });
    for (const file of ["node_modules", "package.json", "pnpm-workspace.yaml"])
      symlinkSync(path.join(root, file), path.join(dir, file));
    writeFileSync(path.join(dir, "scripts/generate-apple-data-tools.ts"), "export {};\n");
    for (const entry of readdirSync(path.join(root, "packages"))) {
      const source = path.join(root, "packages", entry);
      const destination = path.join(dir, "packages", entry);
      if (entry === "apple-data") cpSync(source, destination, { recursive: true });
      else symlinkSync(source, destination);
    }
    for (const entry of readdirSync(path.join(mobile, "node_modules"))) {
      if (entry === "@opensteer") continue;
      symlinkSync(
        path.join(mobile, "node_modules", entry),
        path.join(project, "node_modules", entry),
      );
    }
    for (const entry of readdirSync(path.join(mobile, "node_modules/@opensteer"))) {
      const target =
        entry === "apple-data"
          ? path.join(dir, "packages/apple-data")
          : path.join(mobile, "node_modules/@opensteer", entry);
      symlinkSync(target, path.join(project, "node_modules/@opensteer", entry));
    }
    for (const entry of readdirSync(path.join(mobile, "modules"))) {
      const source = path.join(mobile, "modules", entry);
      const destination = path.join(project, "modules", entry);
      if (entry === "iphone-apps") {
        cpSync(source, destination, {
          recursive: true,
          filter: (file) => !file.endsWith(".generated.swift"),
        });
      } else {
        symlinkSync(source, destination);
      }
    }
    // Copy app.config.ts so `../../scripts/generate-apple-data-tools.ts` resolves to the
    // fixture's no-op stub instead of mutating the live repository during fingerprint scans.
    cpSync(path.join(mobile, "app.config.ts"), path.join(project, "app.config.ts"));
    for (const file of [
      "package.json",
      "fingerprint.config.cjs",
      ".fingerprintignore",
      "assets",
      "src",
    ])
      symlinkSync(path.join(mobile, file), path.join(project, file));
    const plugins = readdirSync(path.join(mobile, "plugins")).filter((name) =>
      name.endsWith(".cjs"),
    );
    for (const name of plugins) {
      const source = path.join(mobile, "plugins", name);
      const destination = path.join(project, "plugins", name);
      if (name.startsWith("with-android-")) cpSync(source, destination);
      else symlinkSync(source, destination);
    }
    const androidPlugins = plugins
      .filter((name) => name.startsWith("with-android-"))
      .map((name) => `plugins/${name}`)
      .sort();
    const runner = {
      ...process.env,
      EXPO_NO_DOTENV: "1",
      OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
    } as NodeJS.ProcessEnv;
    for (const key of [
      "OPENSTEER_MOBILE_RELEASE_EXPECT",
      "OPENSTEER_MOBILE_PLATFORM",
      "EAS_BUILD_PLATFORM",
      "ORG_GRADLE_PROJECT_reactNativeArchitectures",
      "OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE",
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE",
    ])
      delete runner[key];
    const generate = (env: NodeJS.ProcessEnv) =>
      parseFingerprint(
        execFileSync(
          path.join(mobile, "node_modules/.bin/expo-updates"),
          ["fingerprint:generate", "--platform", platform, "--workflow", "managed"],
          { cwd: project, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 90_000 },
        ),
      );
    const inputs = { runner, projectId, version: "0.0.0" };
    const env =
      platform === "ios"
        ? iosEnv({ ...inputs, profileEnv: json.build.store.env })
        : releaseEnv({ ...inputs, profileEnv: trackProfile(json, "beta").env });
    const direct = generate(runner);
    const wrapped = generate(env);
    appendFileSync(
      path.join(project, "plugins/with-android-gradle-heap.cjs"),
      "\n// fingerprint test\n",
    );
    const changed = generate(runner);
    return { androidPlugins, direct, wrapped, changed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.each(["ios", "android"] as const)("real Expo %s fingerprint", (platform) => {
  let fixture: ReturnType<typeof fingerprintFixture>;
  // This integration fixture runs three complete managed native dependency scans.
  beforeAll(() => {
    fixture = fingerprintFixture(platform);
  }, 300_000);
  it("hashes the right plugin files with and without RELEASE_EXPECT", () => {
    const { androidPlugins, direct, wrapped } = fixture;
    expect(androidPlugins.length).toBeGreaterThan(0);
    for (const { sources } of [direct, wrapped]) {
      const included = sources
        .filter((s) => s.hash && s.filePath?.startsWith("plugins/with-android-"))
        .map((s) => s.filePath)
        .sort();
      expect(included).toEqual(platform === "android" ? androidPlugins : []);
      expect(sources.some((s) => s.id === "expoConfig" && s.hash)).toBe(true);
    }
    expect(wrapped.hash).toBe(direct.hash);
  });
  it("responds to Android plugin changes only for Android", () => {
    const { changed, direct } = fixture;
    if (platform === "ios") expect(changed.hash).toBe(direct.hash);
    else expect(changed.hash).not.toBe(direct.hash);
  });
});
