import type { ThreadAccessMode } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  CompanyAnswerSchema,
  CompanyStateSchema,
  driverWithinCeiling,
  type CompanyState,
} from "./company.js";
import { hostApi } from "./host-api.js";
import { PersonalResourceDataSchema } from "./resources.js";
import { RunnerHarnessDriverSchema } from "./runner.js";
import { json } from "./wire-compatibility.test-support.js";

const state = {
  source: "server",
  server: "https://opensteer.acme.com",
  name: "Acme",
  supportUrl: null,
  status: "active",
  joined: true,
  locked: false,
  canLeave: true,
  person: { name: "Ann", email: "ann@acme.com" },
  joinedAt: "2026-12-01T09:00:00.000Z",
  lastAnswerAt: "2026-12-22T10:00:00.000Z",
  freshUntil: null,
  revision: "r1",
  limits: {
    says: ["Only AI accounts from Acme can be used."],
    refused: { accounts: "Not allowed by Acme." },
  },
  provides: {
    instructions: true,
    skills: ["plain"],
    accounts: [
      { key: "ai", id: "hin_1", name: "Acme AI", state: "ready" },
      { key: "spare", name: "Spare", state: "waiting", problem: "Sign-in has not finished yet." },
    ],
    plugins: [
      {
        key: "crm",
        name: "CRM",
        required: true,
        state: "error",
        problem: "CRM could not be installed.",
      },
    ],
  },
  problem: null,
} satisfies CompanyState;

describe("a Home's company as its apps read it", () => {
  it("is null without one, and leaves the settings as they always were", () => {
    const { success } = hostApi["company.get"];
    const none = { company: null, joining: null, finishOn: null };
    expect(success.parse(none)).toEqual(none);
    const all = {
      company: state,
      joining: { server: "https://opensteer.acme.com", state: "failed", problem: "You said no." },
      finishOn: "Ann's Mac",
    };
    expect(success.parse(all)).toEqual(all);
    const settings = {
      kind: "settings",
      settings: null,
      quietTaskDays: 7,
      executionPreferences: {
        accessMode: "auto",
        favorites: [],
        hiddenModels: [],
        history: [],
      },
    };
    expect(PersonalResourceDataSchema.parse(settings)).toEqual(settings);
    expect(PersonalResourceDataSchema.parse({ ...settings, company: state })).toEqual({
      ...settings,
      company: state,
    });
  });

  it("ignores what a newer Home adds to it", () => {
    expect(CompanyStateSchema.parse({ ...state, region: "eu" })).toEqual(state);
  });

  it("keeps a word a newer Home says, so that no app loses its settings to one", () => {
    const newer = {
      company: {
        ...state,
        source: "device-management",
        status: "paused",
        provides: {
          ...state.provides,
          accounts: [{ ...state.provides.accounts[0]!, state: "trial" }],
          plugins: [{ ...state.provides.plugins[0]!, state: "updating" }],
        },
        problem: "Acme paused this computer.",
      },
      joining: { server: "https://opensteer.acme.com", state: "asking-it", problem: null },
      finishOn: null,
    };
    expect(CompanyAnswerSchema.parse(newer)).toEqual(newer);
    // Of a closed list the words of today would be all there may ever be.
    expect(JSON.stringify(json(CompanyAnswerSchema))).not.toMatch(/"(enum|const)"/u);
  });

  it("takes four commands", () => {
    const takes = (command: object) =>
      hostApi["commands.dispatch"].payload.safeParse({ idempotencyKey: "k", ...command }).success;
    expect(takes({ type: "company.join", server: "opensteer.acme.com" })).toBe(true);
    expect(takes({ type: "company.join" })).toBe(false);
    expect(takes({ type: "company.cancel" })).toBe(true);
    expect(takes({ type: "company.leave" })).toBe(true);
    expect(takes({ type: "company.check" })).toBe(true);
    expect(takes({ type: "company.check", server: "opensteer.acme.com" })).toBe(false);
  });
});

describe("the modes an engine is offered with", () => {
  const upTo = (access: ThreadAccessMode | null) => ({ access, by: "Acme" });
  const engine = (...accessModes: ThreadAccessMode[]) =>
    RunnerHarnessDriverSchema.parse({
      accessModes,
      driverKind: "codex",
      readiness: "configured",
      sources: [
        {
          kind: "first-party",
          label: "OpenAI",
          quota: "none",
          sourceId: "openai",
          stateKinds: ["isolated"],
        },
      ],
    });

  it("are those up to the ceiling, and the others say why", () => {
    const codex = engine("approval-required", "auto", "full-access");
    expect(driverWithinCeiling(codex, null)).toBe(codex);
    expect(driverWithinCeiling(codex, upTo(null))).toBe(codex);
    expect(driverWithinCeiling(codex, upTo("full-access"))).toBe(codex);
    expect(driverWithinCeiling(codex, upTo("auto"))).toEqual({
      ...codex,
      accessModes: ["approval-required", "auto"],
      withheldAccessModes: { modes: ["full-access"], reason: "Not allowed by Acme." },
    });
    // An engine that never had it says the same: a task in that mode runs in the next stricter one.
    const within = engine("approval-required", "auto");
    expect(driverWithinCeiling(within, upTo("auto"))).toEqual({
      ...within,
      withheldAccessModes: { modes: ["full-access"], reason: "Not allowed by Acme." },
    });
  });

  it("leave out a mode only a newer Home knows", () => {
    const newer = {
      ...engine("approval-required"),
      withheldAccessModes: {
        modes: ["full-access", "unsupervised"],
        reason: "Not allowed by Acme.",
      },
    };
    expect(RunnerHarnessDriverSchema.parse(newer)).toMatchObject({
      withheldAccessModes: { modes: ["full-access"] },
    });
  });

  it("are none for an engine that can't be held back so far", () => {
    expect(driverWithinCeiling(engine("full-access"), upTo("auto"))).toEqual({
      driverKind: "codex",
      readiness: "unavailable",
      reason: "Not allowed by Acme.",
      withheld: true,
    });
    // An engine that is missing here says so itself, and can be asked again.
    const missing = {
      driverKind: engine("auto").driverKind,
      readiness: "unavailable" as const,
      reason: "Codex isn't installed on this computer.",
    };
    expect(driverWithinCeiling(missing, upTo("auto"))).toBe(missing);
  });
});
