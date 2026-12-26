import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { opensteerReleases, requireReleaseProof, type ReleaseMaker } from "./home-release-proof.js";
// GitHub CLI 2.108.0's own proof, by its own release workflow, as anybody can fetch it.
import proof from "./home-release-proof.fixture.json" with { type: "json" };

const cli: ReleaseMaker = {
  workflow: "https://github.com/cli/cli/.github/workflows/deployment.yml@refs/heads/trunk",
  repositoryId: "212613049",
  subject: "repository_owner_id:59704711:repository_id:212613049:environment:production",
};
const file = new TextEncoder().encode("the released file");
const proven = "12bccbf21c9e85fc4a291a1cc701b875534f460433197ef4aa7924cfbe2d7554";

// The file itself has 13 MB. Only its digest counts here.
vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();
  return { ...crypto, createHash: vi.fn(crypto.createHash) };
});
const asReleased = (sha256 = proven) =>
  vi.mocked(createHash).mockReturnValueOnce({
    update: () => ({ digest: () => sha256 }),
  } as never);

describe("the proof of a release", () => {
  it("holds for the file, the workflow and the repository it names", () => {
    asReleased();
    expect(() => requireReleaseProof(file, proof, cli)).not.toThrow();
  });

  it("is refused for any other file", () => {
    expect(() => requireReleaseProof(file, proof, cli)).toThrow("another file");
  });

  it.each([
    ["ours", opensteerReleases],
    ["another repository with that name", { ...cli, repositoryId: "1" }],
    ["another workflow", { ...cli, workflow: cli.workflow.replace("deployment", "test") }],
    ["a job outside its environment", { ...cli, subject: "repo:cli/cli:ref:refs/heads/trunk" }],
    // A pattern would take both: the name goes on after it, or a dot stands for any character.
    ["the beginning of a branch's name", { ...cli, workflow: cli.workflow.slice(0, -2) }],
    [
      "a name with a dot elsewhere",
      { ...cli, workflow: cli.workflow.replace("/cli/cli", "/cli.cli") },
    ],
  ])("is refused as the proof of %s", (_, maker) => {
    asReleased();
    expect(() => requireReleaseProof(file, proof, maker)).toThrow();
  });

  it("says for whom it was signed when that is somebody else", () => {
    expect(() =>
      requireReleaseProof(file, proof, { ...cli, subject: "repo:cli/cli:ref:refs/heads/trunk" }),
    ).toThrow(`Signed for "${cli.subject}", not "repo:cli/cli:ref:refs/heads/trunk"`);
  });

  it("is refused once a letter of it changed", () => {
    const change = (text: string) => (text.startsWith("A") ? "B" : "A") + text.slice(1);
    const { dsseEnvelope } = proof;
    for (const envelope of [
      {
        ...dsseEnvelope,
        payload: Buffer.from(JSON.stringify({ any: "thing" })).toString("base64"),
      },
      {
        ...dsseEnvelope,
        signatures: dsseEnvelope.signatures.map(({ sig }) => ({ sig: change(sig) })),
      },
    ])
      expect(() => requireReleaseProof(file, { ...proof, dsseEnvelope: envelope }, cli)).toThrow();
    expect(() => requireReleaseProof(file, {}, cli)).toThrow();
  });
});
