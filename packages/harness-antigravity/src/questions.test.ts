import type { AcpElicitationRequest, AcpPermissionRequest } from "@opensteer/harness-acp";
import { describe, expect, it } from "vitest";
import {
  extractAntigravityElicitationForm,
  extractAntigravityPermissionQuestion,
} from "./questions.js";

const otherField = {
  description: "Optional free-form answer to: question",
  title: "Other",
  type: "string",
};

describe("Antigravity ACP questions", () => {
  it("maps Antigravity ask_question's 2-question oneOf + qN_other schema cleanly into 2 custom questions", () => {
    const request: AcpElicitationRequest = {
      message: "The agent has 2 questions.",
      mode: "form",
      requestedSchema: {
        properties: {
          q1: {
            oneOf: [
              {
                const: "(Recommended) Targeted upgrade",
                title: "(Recommended) Targeted upgrade",
              },
              { const: "Quick swap only", title: "Quick swap only" },
              { const: "Full rethink", title: "Full rethink" },
            ],
            title: "How big of an overhaul do you want for the X launch video?",
            type: "string",
          },
          q1_other: {
            description:
              "Optional free-form answer to: How big of an overhaul do you want for the X launch video?",
            title: "Other",
            type: "string",
          },
          q2: {
            oneOf: [
              {
                const: "(Recommended) Keep them, trim tighter",
                title: "(Recommended) Keep them, trim tighter",
              },
              { const: "Keep them at full length", title: "Keep them at full length" },
              { const: "Cut smart home", title: "Cut smart home" },
            ],
            title: "What should we do with the smart home and legacy Windows section?",
            type: "string",
          },
          q2_other: {
            description:
              "Optional free-form answer to: What should we do with the smart home and legacy Windows section?",
            title: "Other",
            type: "string",
          },
        },
        type: "object",
      },
      sessionId: "session-1",
    };

    const form = extractAntigravityElicitationForm(request);
    expect(form).toBeDefined();
    expect(form!.title).toBe("More information needed");
    expect(form!.fields).toHaveLength(2);
    expect(form!.fields[0]).toEqual({
      choices: [
        { label: "(Recommended) Targeted upgrade", value: "(Recommended) Targeted upgrade" },
        { label: "Quick swap only", value: "Quick swap only" },
        { label: "Full rethink", value: "Full rethink" },
      ],
      custom: true,
      id: "q1",
      multiSelect: false,
      prompt: "How big of an overhaul do you want for the X launch video?",
      required: false,
      secret: false,
    });
    expect(form!.fields[1]!.id).toBe("q2");
    expect(form!.fields[1]!.prompt).toBe(
      "What should we do with the smart home and legacy Windows section?",
    );
    expect(form!.fields[1]!.choices).toHaveLength(3);

    // Offered choices go to q1 / q2.
    expect(
      form!.respond({
        q1: ["(Recommended) Targeted upgrade"],
        q2: ["Cut smart home"],
      }),
    ).toEqual({
      action: "accept",
      content: {
        q1: "(Recommended) Targeted upgrade",
        q2: "Cut smart home",
      },
    });

    // Typed custom answers route to q1_other / q2_other.
    expect(
      form!.respond({
        q1: ["Just fix the pacing"],
        q2: ["Cut Ring only"],
      }),
    ).toEqual({
      action: "accept",
      content: {
        q1_other: "Just fix the pacing",
        q2_other: "Cut Ring only",
      },
    });

    // Skipped optional questions are omitted cleanly.
    expect(form!.respond({ q1: ["Quick swap only"] })).toEqual({
      action: "accept",
      content: { q1: "Quick swap only" },
    });
  });

  it("folds multi-select qN + qN_other, keeps numeric order past 10, and handles open-ended qN_other", () => {
    const request: AcpElicitationRequest = {
      message: "The agent has 4 questions.",
      mode: "form",
      requestedSchema: {
        // Go serializes map keys in lexical order: q1, q10, q10_other, q1_other, q2, q2_other, q3_other.
        properties: {
          q1: {
            oneOf: [
              { const: "staging", title: "staging" },
              { const: "production", title: "production" },
            ],
            title: "Which deploy target?",
            type: "string",
          },
          q10: {
            oneOf: [{ const: "Yes", title: "Yes" }],
            title: "Ship it?",
            type: "string",
          },
          q10_other: otherField,
          q1_other: otherField,
          q2: {
            items: {
              anyOf: [
                { const: "typecheck", title: "Type checking" },
                { const: "unit", title: "Unit tests" },
                { const: "fuzz", title: "Fuzzing" },
              ],
            },
            title: "Which checks should run?",
            type: "array",
          },
          q2_other: otherField,
          q3_other: {
            title: "Any extra release notes?",
            type: "string",
          },
        },
        type: "object",
      },
    };

    const form = extractAntigravityElicitationForm(request);
    expect(form).toBeDefined();
    expect(
      form!.fields.map((field) => ({
        custom: field.custom,
        id: field.id,
        multiSelect: field.multiSelect,
        prompt: field.prompt,
      })),
    ).toEqual([
      { custom: true, id: "q1", multiSelect: false, prompt: "Which deploy target?" },
      { custom: true, id: "q2", multiSelect: true, prompt: "Which checks should run?" },
      { custom: false, id: "q3_other", multiSelect: false, prompt: "Any extra release notes?" },
      { custom: true, id: "q10", multiSelect: false, prompt: "Ship it?" },
    ]);

    // Single selection on multi-select stays a 1-element array.
    expect(form!.respond({ q1: ["staging"], q2: ["unit"], q3_other: ["None"] })).toEqual({
      action: "accept",
      content: { q1: "staging", q2: ["unit"], q3_other: "None" },
    });

    // Multi-select custom text goes to q2_other.
    expect(form!.respond({ q2: ["Only integration checks"] })).toEqual({
      action: "accept",
      content: { q2_other: "Only integration checks" },
    });

    // Multi-select multiple choices stay an array.
    expect(form!.respond({ q2: ["typecheck", "fuzz"], q10: ["Yes"] })).toEqual({
      action: "accept",
      content: { q10: "Yes", q2: ["typecheck", "fuzz"] },
    });
  });

  it("supports up to 16 folded multi-select questions (32 raw properties) and declines 17", () => {
    const makeSchema = (count: number) => {
      const properties: Record<string, unknown> = {};
      for (let i = 1; i <= count; i++) {
        properties[`q${i}`] = {
          items: { anyOf: [{ const: "a", title: "A" }] },
          title: `Question ${i}`,
          type: "array",
        };
        properties[`q${i}_other`] = otherField;
      }
      return { properties, type: "object" };
    };

    const sixteen = extractAntigravityElicitationForm({
      message: "The agent has 16 questions.",
      mode: "form",
      requestedSchema: makeSchema(16),
    });
    expect(sixteen?.fields).toHaveLength(16);
    expect(sixteen?.fields.map((field) => field.id)).toEqual(
      Array.from({ length: 16 }, (_, i) => `q${i + 1}`),
    );

    const seventeen = extractAntigravityElicitationForm({
      message: "The agent has 17 questions.",
      mode: "form",
      requestedSchema: makeSchema(17),
    });
    expect(seventeen).toBeUndefined();
  });

  it("routes interaction_* permission requests to non-custom question cards", () => {
    const permission: AcpPermissionRequest = {
      options: [
        { id: "opt-main", kind: "allow_once", label: "main" },
        { id: "opt-dev", kind: "allow_once", label: "dev" },
      ],
      sessionId: "session-1",
      toolCall: { id: "interaction_1", title: "Which branch?" },
    };

    const question = extractAntigravityPermissionQuestion(permission);
    expect(question).toBeDefined();
    expect(question!.field).toEqual({
      choices: [
        { label: "main", value: "opt-main" },
        { label: "dev", value: "opt-dev" },
      ],
      custom: false,
      id: "interaction_1",
      multiSelect: false,
      prompt: "Which branch?",
      secret: false,
    });
    expect(question!.respond({ interaction_1: ["opt-dev"] })).toBe("opt-dev");
    expect(question!.respond({ interaction_1: ["main"] })).toBe("opt-main");
    expect(question!.respond({ interaction_1: ["unknown"] })).toBeNull();

    // Non-interaction tool approvals stay untouched.
    expect(
      extractAntigravityPermissionQuestion({
        ...permission,
        toolCall: { id: "call_1", title: "Run command?" },
      }),
    ).toBeUndefined();
  });
});
