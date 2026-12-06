import {
  HostedAppDeployIdSchema,
  HostedAppIdSchema,
  HostedAppKeySchema,
} from "@opensteer/control-plane-protocol";
import { createAppArchive } from "@opensteer/shared/appArchive";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSinglePassWrappedDockerfile,
  injectProxyIntoRailpackPlan,
  RailpackHostedAppBuilder,
} from "./builder.js";

describe("RailpackHostedAppBuilder (single-pass)", () => {
  it("wraps a Dockerfile in a single build pass without any intermediate base image push", () => {
    const wrapped = buildSinglePassWrappedDockerfile(
      "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\n",
      "registry.fly.io/opensteer-app-proxy@sha256:abc",
      "node server.js",
    );
    expect(wrapped).toContain(
      "COPY --from=registry.fly.io/opensteer-app-proxy@sha256:abc /opensteer-app-proxy /usr/local/bin/opensteer-app-proxy",
    );
    expect(wrapped).toContain(
      'ENTRYPOINT ["/usr/local/bin/opensteer-app-proxy", "--", "/bin/sh", "-c"]',
    );
    expect(wrapped).toContain('CMD ["node server.js"]');
  });

  it("injects opensteer-app-proxy directly into railpack-plan.json deploy inputs", () => {
    const plan = JSON.stringify({
      steps: [{ name: "install" }],
      deploy: {
        base: { image: "ghcr.io/railwayapp/railpack-runtime:latest" },
        inputs: [{ step: "install" }],
        startCommand: "python3 app.py",
      },
    });
    const patched = JSON.parse(
      injectProxyIntoRailpackPlan(
        plan,
        "registry.fly.io/opensteer-app-proxy@sha256:abc",
        "python3 -B 'server.py'",
      ),
    ) as { deploy: { inputs: unknown[]; startCommand: string } };
    expect(patched.deploy.inputs).toContainEqual({
      image: "registry.fly.io/opensteer-app-proxy@sha256:abc",
      include: ["/usr/local/bin/opensteer-app-proxy"],
    });
    expect(patched.deploy.startCommand).toBe(
      "exec /usr/local/bin/opensteer-app-proxy -- /bin/sh -c 'python3 -B '\\''server.py'\\'''",
    );
  });

  it("sends a single build and registry push to the private BuildKit service", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "hosted-builder-test-"));
    const traceFile = join(binDir, "trace.log");
    const fakeRailpack = join(binDir, "railpack");
    const fakeBuildctl = join(binDir, "buildctl");

    await writeFile(
      fakeRailpack,
      `#!/bin/sh
echo "railpack $*" >> "${traceFile}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--plan-out" ]; then PLAN="$2"; shift 2; continue; fi
  shift
done
printf '{"steps":[],"deploy":{"inputs":[],"startCommand":"node server.js"}}\n' > "$PLAN"
`,
    );
    await writeFile(
      fakeBuildctl,
      `#!/bin/sh
echo "buildctl $*" >> "${traceFile}"
`,
    );
    await chmod(fakeRailpack, 0o755);
    await chmod(fakeBuildctl, 0o755);

    try {
      const builder = new RailpackHostedAppBuilder({
        registryPrefix: "registry.fly.io",
        proxyImage: "registry.fly.io/opensteer-app-proxy@sha256:deadbeef",
        railpackBin: fakeRailpack,
        buildctlBin: fakeBuildctl,
        buildkitHost: "tcp://opensteer-buildkit.flycast:1234",
      });

      const archive = createAppArchive([
        { path: "server.js", content: new TextEncoder().encode("console.log('hi');") },
      ]);
      const result = await builder.build({
        deployId: HostedAppDeployIdSchema.parse("hdp_11111111-1111-4111-8111-111111111111"),
        hostedAppId: HostedAppIdSchema.parse("had_11111111-1111-4111-8111-111111111111"),
        appKey: HostedAppKeySchema.parse("abcdefghijklmnop12345678"),
        sourceSha256: archive.sha256,
        archive: archive.archive,
        startCommand: "/opt/homebrew/bin/node server.js",
        registryToken: "test-token",
      });

      expect(result.imageRef).toBe(
        `registry.fly.io/os-app-v2-abcdefghijklmnop12345678:hdp_11111111-1111-4111-8111-111111111111`,
      );
      expect(result.startCommand).toBe("node server.js");

      const traceLines = (await readFile(traceFile, "utf8")).trim().split("\n");
      expect(traceLines[0]).toContain("railpack prepare --start-cmd node server.js");
      const buildctlLines = traceLines.filter((line) => line.startsWith("buildctl "));
      expect(buildctlLines).toHaveLength(1);
      expect(buildctlLines[0]).not.toContain(":base-");
      expect(buildctlLines[0]).toContain("--addr tcp://opensteer-buildkit.flycast:1234");
      expect(buildctlLines[0]).toContain(`name=${result.imageRef},push=true`);
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  });

  it("kills the buildctl process group immediately when cancelled via AbortSignal", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "hosted-builder-cancel-"));
    const fakeBuildctl = join(binDir, "buildctl");
    await writeFile(fakeBuildctl, "#!/bin/sh\nsleep 30\n");
    await chmod(fakeBuildctl, 0o755);

    try {
      const builder = new RailpackHostedAppBuilder({
        registryPrefix: "registry.fly.io",
        proxyImage: "registry.fly.io/opensteer-app-proxy@sha256:deadbeef",
        buildctlBin: fakeBuildctl,
      });
      const archive = createAppArchive([
        { path: "Dockerfile", content: new TextEncoder().encode("FROM alpine:3.20\n") },
      ]);
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 150);

      await expect(
        builder.build({
          deployId: HostedAppDeployIdSchema.parse("hdp_11111111-1111-4111-8111-111111111111"),
          hostedAppId: HostedAppIdSchema.parse("had_11111111-1111-4111-8111-111111111111"),
          appKey: HostedAppKeySchema.parse("abcdefghijklmnop12345678"),
          sourceSha256: archive.sha256,
          archive: archive.archive,
          startCommand: "sh",
          signal: controller.signal,
        }),
      ).rejects.toThrow(/Build cancelled|aborted/iu);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  });
});
