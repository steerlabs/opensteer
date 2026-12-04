import { expect, it } from "vitest";
import {
  computerConnectionCommands,
  runnerDistributionPrefix,
  runnerImageReference,
} from "./connection-commands.js";

it("uses the caller's release image and keeps each enrollment in its own storage", () => {
  const revision = "a".repeat(40);
  const result = computerConnectionCommands({
    deploymentShape: { kind: "personal" },
    enrollmentId: "ren_9f3c1d20-7a44-4c11-8b02-6d5e8f0a1b2c",
    hostOrigin: "https://host.example",
    name: "My Mac",
    token: "test-token",
    runnerDistribution: null,
    runnerImage: runnerImageReference(revision, "registry.example/opensteer"),
  });
  expect(result.bareHost).toBeNull();
  expect(result.container).toMatch(/^docker run --detach --restart unless-stopped /u);
  expect(result.container).not.toContain(" --rm ");
  expect(result.container).toContain(`registry.example/opensteer/runner:sha-${revision}`);
  expect(result.container).toContain(
    "--volume opensteer-computer-9f3c1d207a444c118b026d5e8f0a1b2c:/var/lib/opensteer",
  );
});

it("builds a temporary container command with --rm and no restart or volume, while keeping the shell command unchanged", () => {
  const revision = "b".repeat(40);
  const baseInput = {
    deploymentShape: { kind: "personal" } as const,
    enrollmentId: "ren_9f3c1d20-7a44-4c11-8b02-6d5e8f0a1b2c",
    hostOrigin: "https://host.example",
    name: "Cloud box",
    token: "test-token",
    runnerDistribution: runnerDistributionPrefix("https://releases.example", revision),
    runnerImage: runnerImageReference(revision, "registry.example/opensteer"),
  };
  const permanent = computerConnectionCommands(baseInput);
  const temporary = computerConnectionCommands({ ...baseInput, ephemeral: true });

  expect(temporary.container).toMatch(/^docker run --detach --rm /u);
  expect(temporary.container).not.toContain("--restart");
  expect(temporary.container).not.toContain("--volume");
  expect(temporary.container).not.toContain("opensteer-computer-");
  expect(temporary.container).toContain("--env OPENSTEER_RUNNER_DATA_DIR='/var/lib/opensteer'");
  expect(temporary.container).toContain(`registry.example/opensteer/runner:sha-${revision}`);
  expect(temporary.bareHost).toBe(permanent.bareHost);
});
