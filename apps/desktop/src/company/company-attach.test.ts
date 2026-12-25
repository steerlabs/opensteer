import type { HostSessionObservation } from "@opensteer/client/auth";
import { classifyClientFailure, HostTransportError } from "@opensteer/client/connections";
import { presentActionFailure } from "@opensteer/client/feedback";
import { mockCompanyState } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import type { CompanyState, HostApiClient } from "@opensteer/protocol";
import type { SystemFolderContent } from "@opensteer/shared/systemFolder";
import { describe, expect, it, vi } from "vitest";
import { CompanyAttachRule } from "./company-attach.js";

const server = "https://opensteer.acme.example";
const own = createId("deployment");
const other = createId("deployment");
const folder = (settings: unknown, secrets: Record<string, string> = {}): SystemFolderContent => ({
  kind: "files",
  revision: "r",
  files: { "settings.json": JSON.stringify(settings) },
  secrets,
});
const lock = folder({ company: server });

function rule(
  content: SystemFolderContent | (() => SystemFolderContent),
  company: CompanyState | null | "older" | "away" = null,
) {
  const get = vi.fn(async () => {
    if (company === "away") throw new HostTransportError("unreachable");
    return company === "older"
      ? { ok: false, error: { code: "conflict", reason: "unsupported", message: "Update it." } }
      : { ok: true, data: { company } };
  });
  const api = vi.fn(() => ({ "company.get": get }) as unknown as HostApiClient);
  return {
    get,
    rule: new CompanyAttachRule({
      api,
      folder: async () => (typeof content === "function" ? content() : content),
      own: async () => own,
    }),
  };
}
const said = async (attach: Promise<void>) =>
  attach.then(
    () => null,
    (error: unknown) => presentActionFailure(error, "connect this computer"),
  );
const joined = mockCompanyState("joined")!;

describe("attaching this computer", () => {
  it("asks nobody without a lock", async () => {
    for (const content of [{ kind: "none" } as const, folder({ name: "Acme" })]) {
      const { get, rule: free } = rule(content);
      await free.assertMayAttach(other);
      expect(get).not.toHaveBeenCalled();
    }
  });

  it("takes this computer to an Opensteer that joined the company, and to its own", async () => {
    await rule(lock, joined).rule.assertMayAttach(other);
    // However it stands with its company just now, also in a newer Home's word.
    for (const status of ["waiting", "join-again", "paused"])
      await rule(lock, { ...joined, status }).rule.assertMayAttach(other);
    const mine = rule(lock);
    await mine.rule.assertMayAttach(own);
    expect(mine.get).not.toHaveBeenCalled();
  });

  it.each([
    ["without a company", null],
    ["of another company", { ...joined, server: "https://opensteer.other.example" }],
    ["that has not joined yet", mockCompanyState("locked")],
    ["whose company ended", mockCompanyState("ended")],
    ["that is out of it in a newer Home's word", { ...joined, joined: false, status: "expelled" }],
    ["from before companies", "older" as const],
  ])("refuses one %s in one sentence", async (_, company) => {
    expect(await said(rule(lock, company).rule.assertMayAttach(other))).toBe(
      "This computer belongs to the company at opensteer.acme.example, so it can only use an Opensteer that joined it.",
    );
  });

  it("refuses every other Opensteer while the folder can't be used, for its reason", async () => {
    const problem = "Someone other than an administrator can change the System folder.";
    expect(await said(rule({ kind: "unusable", problem }).rule.assertMayAttach(other))).toBe(
      problem,
    );
    // Somebody can repair it, so this one is worth asking again; another company's Opensteer not.
    for (const [content, stands] of [
      [{ kind: "unusable", problem }, false],
      [lock, true],
    ] as const)
      await expect(rule(content).rule.assertMayAttach(other)).rejects.toMatchObject({ stands });
    // A lock beside anything else is no lock.
    expect(
      await said(rule(folder({ company: server }, { key: "x" })).rule.assertMayAttach(other)),
    ).toMatch(/cannot hold anything else/u);
  });

  it("lets nobody who is no administrator keep this app from an Opensteer", async () => {
    const problem = "Someone other than an administrator can change the System folder.";
    const strangers = { kind: "unusable", problem, strangers: true } as const;
    let content: SystemFolderContent = strangers;
    const { rule: guarded } = rule(() => content);
    await expect(guarded.assertMayAttach(other)).resolves.toBeUndefined();
    // Where a lock was, that is no way to get rid of it.
    content = lock;
    await expect(guarded.assertMayAttach(other)).rejects.toThrow(/belongs to the company/u);
    content = strangers;
    await expect(guarded.assertMayAttach(other)).rejects.toThrow(problem);
  });

  it("is not a refusal when the Opensteer only can't answer now", async () => {
    const error: unknown = await rule(lock, "away")
      .rule.assertMayAttach(other)
      .catch((reason: unknown) => reason);
    expect(classifyClientFailure(error).retryable).toBe(true);
  });
});

describe("the window's sessions behind the rule", () => {
  const ready = { attachmentKey: "k", deploymentId: other, outcome: "ready" } as const;
  function sessions(guarded: CompanyAttachRule) {
    let publish: (observation: HostSessionObservation) => void = () => {};
    const port = guarded.guard({
      abandonAuthorization: () => {},
      closeCurrent: async () => {},
      establish: async () => {
        publish(ready);
        return ready;
      },
      subscribe: (listener) => {
        publish = listener;
        return () => {};
      },
    });
    const heard = vi.fn();
    port.subscribe(heard);
    return { heard, port };
  }

  it("passes everything on at once without a lock", async () => {
    const { heard, port } = sessions(rule({ kind: "none" }).rule);
    const opening = port.establish(other);
    expect(heard).toHaveBeenCalledWith(ready);
    await expect(opening).resolves.toBe(ready);
  });

  it("never lets a refused Opensteer count as ready", async () => {
    const guarded = rule(lock).rule;
    await guarded.read();
    const { heard, port } = sessions(guarded);
    await expect(port.establish(other)).rejects.toMatchObject({
      failure: { reason: "company-attach" },
    });
    expect(heard).not.toHaveBeenCalled();
  });
});
