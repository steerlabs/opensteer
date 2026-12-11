import { connectedAgentIdentity } from "@opensteer/client/host";
import { mockConnectedAgents } from "@opensteer/client/mock";
import { describe, expect, it } from "vitest";
import { readAsDrawn } from "../screens/read-as-drawn.test-support.js";
import { whoLines } from "./agent-who.js";

const named = (label: string) =>
  mockConnectedAgents("seeded").connections.find((connection) => connection.label === label)!;

describe("who the agent is, on the phone", () => {
  const who = (label: string, redirect?: string, withdrawnAt?: string) =>
    connectedAgentIdentity(named(label), redirect, withdrawnAt ?? null).who;

  it("says a verified agent in the Home's words, and a self-given name as such", () => {
    expect(readAsDrawn(whoLines(who("Errand"), { consent: true }))).toMatchObject({
      heading: "AgentPay",
      verified: true,
      warning: "Only allow this if you started it yourself.",
    });
    expect(readAsDrawn(whoLines(who("Claude"), { consent: false }))).toMatchObject({
      heading: "Claude",
      detail: "https://claude.ai",
      verified: true,
      warning: null,
    });
    expect(readAsDrawn(whoLines(who("Grok"), { consent: true }))).toMatchObject({
      heading: "Says it is “Grok”",
      detail: "https://grok.com",
      verified: false,
    });
    expect(readAsDrawn(whoLines(who("Claude Code"), { consent: true }))).toMatchObject({
      heading: "Says it is “Claude Code”",
      detail: "an app on this computer",
    });
  });

  it("guesses nothing from a domain for an older Home, and says when verification was withdrawn", () => {
    expect(readAsDrawn(whoLines(who("Shop helper"), { consent: true }))).toMatchObject({
      heading: "Says it is “Shop helper”",
      detail: "https://shophelper.example",
      verified: false,
    });
    const withdrawn = whoLines(who("ChatGPT", undefined, "2026-11-17T09:00:00.000Z"), {
      consent: false,
    });
    expect(withdrawn.verified).toBe(false);
    expect(withdrawn.withdrawn?.line).toMatch(/^No longer verified since /u);
    expect(withdrawn.withdrawn?.detail).toBe("Check its last action or disconnect it.");
  });
});
