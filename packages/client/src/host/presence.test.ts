import { describe, expect, it, vi } from "vitest";
import { decodePresenceProof, presenceInputDigest } from "@opensteer/core";
import { HostClientRequestError } from "./client.js";
import {
  PresenceCancelledError,
  presenceReason,
  presenceSubject,
  sendWithPresence,
  type PresenceAnswer,
  type PresenceAsk,
} from "./presence.js";

const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "s".repeat(86) };
const required = () =>
  new HostClientRequestError({
    code: "forbidden",
    reason: "presence-required",
    status: 403,
    message: "Confirm it’s you to continue.",
  });
const revoke = { type: "machine.revoke", idempotencyKey: "k", machineId: "dev_1" };

function sender(answers: readonly ("ok" | "required" | Error)[]) {
  const sent: (string | undefined)[] = [];
  const send = vi.fn(async (presence?: string) => {
    sent.push(presence);
    const next = answers[sent.length - 1];
    if (next === "required") throw required();
    if (next instanceof Error) throw next;
    return { type: "machine.revoke" };
  });
  return { send, sent };
}

function prover(answer: PresenceAnswer) {
  const asks: PresenceAsk[] = [];
  return {
    asks,
    prove: vi.fn(async (ask: PresenceAsk) => {
      asks.push(ask);
      return answer;
    }),
  };
}

const run = (
  send: (presence?: string) => Promise<unknown>,
  prove: ((ask: PresenceAsk) => Promise<PresenceAnswer>) | undefined,
  sessionId: string | null = "ses_1",
) =>
  sendWithPresence({
    sessionId,
    prover: prove,
    subject: () => ({ type: revoke.type, input: revoke }),
    reason: (subject) => presenceReason(subject, () => "Tim's iMac"),
    send,
  });

describe("sending a command that needs the person present", () => {
  it("sends it as is, and asks no device when the Home needs nothing more", async () => {
    const { send, sent } = sender(["ok"]);
    const device = prover(proof);
    await run(send, device.prove);
    expect(sent).toEqual([undefined]);
    expect(device.prove).not.toHaveBeenCalled();
  });

  it("proves it on this device when asked, for this exact command, then sends it once more", async () => {
    const { send, sent } = sender(["required", "ok"]);
    const device = prover(proof);
    await run(send, device.prove);
    expect(device.asks).toEqual([
      {
        sessionId: "ses_1",
        command: "machine.revoke",
        inputDigest: presenceInputDigest(revoke),
        reason: "remove Tim's iMac",
      },
    ]);
    expect(sent).toHaveLength(2);
    expect(decodePresenceProof(sent[1])).toEqual(proof);
  });

  it("ends quietly when the person cancels the prompt: nothing is sent again", async () => {
    const { send, sent } = sender(["required"]);
    await expect(run(send, prover("cancelled").prove)).rejects.toBeInstanceOf(
      PresenceCancelledError,
    );
    expect(sent).toHaveLength(1);
  });

  it("says one plain sentence when this device cannot prompt, or the proof is refused again", async () => {
    for (const [answers, prove, sessionId] of [
      [["required"], prover("unavailable").prove, "ses_1"],
      [["required"], undefined, "ses_1"],
      [["required"], prover(proof).prove, null],
      [["required", "required"], prover(proof).prove, "ses_1"],
    ] as const) {
      const { send } = sender(answers);
      await expect(run(send, prove, sessionId)).rejects.toMatchObject({
        reason: "presence-required",
        message: "Sign in again to continue.",
      });
    }
  });

  it("sends it once more as it was when the person signed in again instead of a proof", async () => {
    const { send, sent } = sender(["required", "ok"]);
    await run(send, prover("signed-in-again").prove);
    expect(sent).toEqual([undefined, undefined]);
    // Refused again all the same: the one plain sentence, never a loop.
    const again = sender(["required", "required"]);
    await expect(run(again.send, prover("signed-in-again").prove)).rejects.toMatchObject({
      message: "Sign in again to continue.",
    });
    expect(again.sent).toHaveLength(2);
  });

  it("passes any other refusal through untouched", async () => {
    const refusal = new HostClientRequestError({ code: "not_found", status: 404, message: "Gone" });
    const { send } = sender([refusal]);
    await expect(run(send, prover(proof).prove)).rejects.toBe(refusal);
  });

  it("proves an approval for the proposal the Home stored, read as the Home reads it", () => {
    const approval = {
      type: "request.command.approve",
      requestId: "req_1",
      expectedRevision: "1",
      idempotencyKey: "a",
    };
    const subject = presenceSubject(approval, (id) =>
      id === "req_1"
        ? { type: "runner.enrollment.createPhone", command: { name: "Work phone" } }
        : null,
    );
    expect(subject?.type).toBe("runner.enrollment.createPhone");
    expect(presenceInputDigest(subject!.input)).toBe(
      presenceInputDigest({ type: "runner.enrollment.createPhone", name: "Work phone" }),
    );
    expect(presenceSubject({ ...approval, requestId: "req_2" }, () => null)).toBeNull();
    expect(presenceReason(subject!, () => null)).toBe("add a phone");
  });

  it("says allowing an agent's ask for an app's data lets agents use an app", () => {
    // The Home asks this of `request.respond` only when allowing makes or raises such a grant.
    expect(presenceReason({ type: "request.respond", input: {} }, () => null)).toBe(
      "let agents use an app",
    );
  });

  it("names where Opensteer moves in the prompt to move it", () => {
    const move = (target: Readonly<Record<string, unknown>>) =>
      presenceReason({ type: "mainComputer.change.start", input: { target } }, (id) =>
        id === "dev_air" ? "MacBook Air" : null,
      );
    expect(move({ kind: "device", deviceId: "dev_air" })).toBe("move Opensteer to MacBook Air");
    expect(move({ kind: "cloud-computer", computerId: "cc_1" })).toBe(
      "move Opensteer to your Cloud Computer",
    );
    expect(move({ kind: "device", deviceId: "dev_gone" })).toBe("move Opensteer");
  });
});
