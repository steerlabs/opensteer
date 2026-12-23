import { describe, expect, it } from "vitest";
import {
  isLikelyRewriteOf,
  isShortInterimNarration,
  isThinReply,
  looksLikeInterimNarration,
  retainedAnswerIds,
  selectNotificationAnswerId,
  type TurnReplyEntry,
} from "./turn-replies.js";

const longReport = [
  "Across recent X threads, builders have moved past letting two agents free chat in an open loop.",
  "",
  "1. Cross model builder plus adversarial critic: split writing and reviewing across different model families to break self preference bias and shared blind spots.",
  "2. Parallel councils plus blind peer review: fan one prompt out to multiple frontier models, rank anonymized answers, and synthesize disagreements cleanly.",
  "3. Coordinator routing plus isolated worktrees: give one coordinator the plan and give workers isolated lanes.",
].join("\n");

const revisedReport = [
  "Across recent X threads, builders have moved past letting two agents free chat in an open loop.",
  "",
  "1. Cross model builder plus adversarial critic: split writing and reviewing across different model families to break self preference bias and shared blind spots.",
  "2. Parallel councils plus blind peer review: fan one prompt out to multiple frontier models, rank anonymized answers, and synthesize disagreements cleanly.",
  "3. Coordinator routing plus isolated worktrees: give one coordinator the plan and give workers isolated lanes with blind review before merge.",
].join("\n");

const secondDistinctReport = [
  "## Billing reconciliation",
  "",
  "Separately, I audited the quarterly invoice export and reconciled all fourteen Stripe payout batches against the general ledger.",
  "Every disputed charge now maps to a verified refund receipt with zero unresolved variances.",
].join("\n");

describe("turn-replies", () => {
  it("distinguishes interim narration from answer openers", () => {
    expect(looksLikeInterimNarration("Let me check the logs first.")).toBe(true);
    expect(isShortInterimNarration("I'm running the test suite now.")).toBe(true);
    expect(looksLikeInterimNarration("Let me be clear: this fails on empty input.")).toBe(false);
    expect(looksLikeInterimNarration("Let me summarize the root cause.")).toBe(false);
    expect(isShortInterimNarration("Let me check:\n\n- item one\n- item two")).toBe(false);
  });

  it("tells a short sign-off from a reply with structure of its own", () => {
    expect(isThinReply("Closed the tab.")).toBe(true);
    expect(
      isThinReply(
        "Good catch: this active session had cached the earlier hooks.json entry, so I updated the hook script and verified it now exits immediately.",
      ),
    ).toBe(true);
    // A closing question or link says as little about the answer above it as "Done." does.
    expect(isThinReply("Want me to deploy now?")).toBe(true);
    expect(isThinReply("Check [the report](https://example.com/report).")).toBe(true);
    expect(isThinReply("## Summary\nAll done.")).toBe(false);
    expect(isThinReply("- First caveat\n- Second caveat")).toBe(false);
  });

  it("retains explicit final_answer replies including file-only finals and post-hook caveats", () => {
    const entries: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "final_answer" },
      {
        kind: "assistant",
        id: "m2",
        text: "Double checked the breakdown above against the live X posts.\n\n- Caveat one on promotional posts.\n- Caveat two on secondary summaries.",
      },
    ];
    expect(retainedAnswerIds(entries, "m2")).toEqual(["m1"]);

    const fileOnly: TurnReplyEntry[] = [
      { kind: "assistant", id: "f1", text: "", hasRichParts: true, phase: "final_answer" },
      { kind: "assistant", id: "f2", text: "Double checked the export." },
    ];
    expect(retainedAnswerIds(fileOnly, "f2")).toEqual(["f1"]);
  });

  it("retains an unphased substantive answer across housekeeping tools before a thin sign-off", () => {
    const entries: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport },
      { kind: "reasoning" },
      { kind: "tool", namespace: "mcp:opensteer", name: "mcp__opensteer__tab_close" },
      { kind: "tool", namespace: "opensteer", name: "tab_organize" },
      { kind: "tool", namespace: "claude", name: "TaskStop" },
      { kind: "tool", stepKind: "plan", name: "update_plan" },
      { kind: "assistant", id: "m2", text: "Closed the extra tabs." },
    ];
    expect(retainedAnswerIds(entries, "m2")).toEqual(["m1"]);
    // Disabled when allowThinHeuristic is false (e.g. stopped/failed or no tool evidence).
    expect(retainedAnswerIds(entries, "m2", { allowThinHeuristic: false })).toEqual([]);
  });

  it("keeps a long answer one step before the sign-off, and a shorter one only when nothing was done", () => {
    const edit: TurnReplyEntry = { kind: "tool", namespace: "claude", name: "Edit" };
    const kept = (text: string, ...between: TurnReplyEntry[]) =>
      retainedAnswerIds(
        [
          { kind: "assistant", id: "answer", text },
          ...between,
          { kind: "assistant", id: "signoff", text: "Done." },
        ],
        "signoff",
      );
    const shorter = secondDistinctReport.slice(0, 250);
    expect(kept(longReport, edit)).toEqual(["answer"]);
    expect(kept(longReport, { kind: "work" })).toEqual(["answer"]);
    expect(kept(longReport, edit, edit)).toEqual([]);
    expect(kept(longReport, { kind: "work", count: 13 })).toEqual([]);
    expect(kept(shorter)).toEqual(["answer"]);
    expect(kept(shorter, edit)).toEqual([]);
    // However much tidying up came between.
    const close: TurnReplyEntry = { kind: "tool", namespace: "opensteer", name: "tab_close" };
    expect(kept(shorter, close, close, close, close, close, close)).toEqual(["answer"]);
  });

  it("keeps the answer before a sign-off that asks, links or carries a file", () => {
    for (const signoff of [
      { text: "Want me to open the pull request?" },
      { text: "The pull request is https://example.com/pull/12." },
      { text: "Here is the export.", hasRichParts: true },
    ])
      expect(
        retainedAnswerIds(
          [
            { kind: "assistant", id: "answer", text: longReport },
            { kind: "assistant", id: "signoff", ...signoff },
          ],
          "signoff",
        ),
      ).toEqual(["answer"]);
  });

  it("looks past brief notes to the answer, and never past a longer reply", () => {
    const signoff = { kind: "assistant", id: "signoff", text: "Done." } as const;
    const answer = { kind: "assistant", id: "answer", text: longReport } as const;
    expect(
      retainedAnswerIds(
        [
          answer,
          { kind: "assistant", id: "note", text: "The watch is on." },
          { kind: "tool", namespace: "opensteer", name: "tab_close" },
          signoff,
        ],
        "signoff",
      ),
    ).toEqual(["answer"]);
    expect(
      retainedAnswerIds(
        [
          answer,
          { kind: "assistant", id: "note", text: `I'm checking the export. ${"word ".repeat(40)}` },
          signoff,
        ],
        "signoff",
      ),
    ).toEqual([]);
  });

  it("deduplicates near-identical Latin, Cyrillic, and Chinese rewrites while keeping distinct same-topic answers", () => {
    expect(isLikelyRewriteOf({ text: longReport }, { text: revisedReport })).toBe(true);
    expect(isLikelyRewriteOf({ text: longReport }, { text: secondDistinctReport })).toBe(false);

    const cyrillicA =
      "По итогам проверки сервиса авторизации обнаружена проблема кэширования токенов доступа при повторном входе пользователя в рабочую сессию и восстановлении соединения после перезапуска узла.";
    const cyrillicB =
      "По итогам проверки сервиса авторизации обнаружена проблема кэширования токенов доступа при повторном входе пользователя в рабочую сессию и восстановлении соединения после перезапуска узла и очистки очереди.";
    expect(isLikelyRewriteOf({ text: cyrillicA }, { text: cyrillicB })).toBe(true);

    const chineseA =
      "本次检查确认身份验证服务在重新连接后会保留过期的会话令牌，导致后台同步任务持续返回权限错误，需要立即清理缓存并重新签发凭证以恢复正常处理流程。";
    const chineseB =
      "本次检查确认身份验证服务在重新连接后会保留过期的会话令牌，导致后台同步任务持续返回权限错误，需要立即清理缓存并重新签发凭证以恢复正常处理流程并补充监控告警。";
    expect(isLikelyRewriteOf({ text: chineseA }, { text: chineseB })).toBe(true);

    const topicPass =
      "## Migration audit\n\nChecked the billing pipeline, Stripe webhook handler, Postgres schema constraints, and retry queue across staging. All fourteen checks passed with zero data loss and clean rollback scripts, so shipping today is safe.";
    const topicFail =
      "## Migration audit\n\nRe-ran the billing pipeline, Stripe webhook handler, Postgres schema constraints, and retry queue in production dry-run. Two foreign-key locks timed out under load and caused duplicate invoice rows, so we must hold the release.";
    expect(isLikelyRewriteOf({ text: topicPass }, { text: topicFail })).toBe(false);

    const rewrittenEntries: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "final_answer" },
      { kind: "assistant", id: "m2", text: revisedReport },
    ];
    expect(retainedAnswerIds(rewrittenEntries, "m2")).toEqual([]);

    const distinctEntries: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "final_answer" },
      { kind: "assistant", id: "m2", text: secondDistinctReport },
    ];
    expect(retainedAnswerIds(distinctEntries, "m2")).toEqual(["m1"]);

    // Repeated caption text must never drop an earlier answer that carries files or rich parts.
    const withAttachment: TurnReplyEntry[] = [
      { kind: "assistant", id: "a1", text: longReport, phase: "final_answer", hasRichParts: true },
      { kind: "assistant", id: "a2", text: revisedReport },
    ];
    expect(retainedAnswerIds(withAttachment, "a2")).toEqual(["a1"]);
  });

  it("never retains commentary or partial_answer messages through the thin fallback", () => {
    const entries: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "commentary" },
      { kind: "assistant", id: "m2", text: "All set." },
    ];
    expect(retainedAnswerIds(entries, "m2")).toEqual([]);
  });

  it("picks notification preview body conservatively without hiding failures, questions, attachments, or post-work replies", () => {
    // Safe: thin sign-off after housekeeping tool.
    const safeHousekeeping: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport },
      { kind: "tool", namespace: "opensteer", name: "tab_close" },
      { kind: "assistant", id: "m2", text: "Closed the tab." },
    ];
    expect(selectNotificationAnswerId(safeHousekeeping, "m2")).toBe("m1");

    // Safe: thin sign-off directly after explicit final with no real work between.
    const safeNoTool: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "final_answer" },
      { kind: "assistant", id: "m2", text: "Double checked the links." },
    ];
    expect(selectNotificationAnswerId(safeNoTool, "m2")).toBe("m1");

    // Unsafe: real work ran between old report and failure note -> keep terminal!
    const postRealWorkFailure: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "final_answer" },
      { kind: "tool", namespace: "codex", name: "shell" },
      { kind: "assistant", id: "m2", text: "The deploy failed, so nothing was published." },
    ];
    expect(selectNotificationAnswerId(postRealWorkFailure, "m2")).toBe("m2");

    // Unsafe: closing question -> keep terminal!
    const closingQuestion: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "final_answer" },
      { kind: "assistant", id: "m2", text: "Should I publish now?" },
    ];
    expect(selectNotificationAnswerId(closingQuestion, "m2")).toBe("m2");

    // Unsafe: terminal carries an attachment -> keep terminal!
    const terminalAttachment: TurnReplyEntry[] = [
      { kind: "assistant", id: "m1", text: longReport, phase: "final_answer" },
      { kind: "assistant", id: "m2", text: "Exported.", hasRichParts: true },
    ];
    expect(selectNotificationAnswerId(terminalAttachment, "m2")).toBe("m2");
  });
});
