import {
  AgentOperationEndingSchema,
  formatRequestOperationDetail,
  ThreadIdSchema,
  type AgentCommandActivity,
  type AgentConnectionId,
  type AgentOperationView,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { mockAgentWork, mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { agentWho, agentWhoOriginParts, agentWithdrawnLine } from "./agent-identity.js";
import { agentDock } from "./agent-view.js";
import {
  activityRows,
  namedAgent,
  operationDecisionField,
  operationRequestView,
  operationRow,
  requestAgentId,
  requestDetailText,
} from "./agent-work.js";
import { connectedAgentActivity, connectedAgentIdentity } from "./connected-agent-view.js";

it("distinguishes unverified claims without a logo", () => {
  for (const [clientName, initial] of [
    ["ChatGPT", "Ch"],
    ["Claude", "Cl"],
  ] as const) {
    const agent = namedAgent({ clientName, label: "" });
    expect(agent).toMatchObject({ initial, providerId: null });
  }
});

const now = new Date("2026-11-20T12:00:00.000Z");
const { connections } = mockConnectedAgents("seeded", now);
const named = (label: string) => connections.find((connection) => connection.label === label)!;
const seed = mockAgentWork({
  now,
  userId: "usr_0192f4a1-0000-4000-8000-000000000001",
  connections,
});
const agents = mockAgentWorkAgents;
/** What the agent did, oldest first. */
const work = (connectionId: AgentConnectionId) =>
  seed.operations
    .filter((row) => row.connectionId === connectionId)
    .map(({ operation }) => operation);
const asksOf = (requests: typeof seed.requests, connectionId: AgentConnectionId) =>
  requests.filter((request) => request.originatingConnectionId === connectionId);
const taskThreadId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001");

describe("an origin that does not parse", () => {
  const addresses = (parts: readonly unknown[]) =>
    parts.filter((part) => typeof part === "object" && part !== null && "address" in part);

  it("is never drawn as an address, on an origin's line or under the heading", () => {
    const origin = "evil.example\u202E/moc.elgoog";
    expect(
      addresses(
        agentWhoOriginParts({
          role: "verified",
          name: "Claude",
          origin,
          roleLabel: "Holds the access",
        }),
      ),
    ).toEqual([]);
    const unparsed = agentWho({
      clientName: "Grok",
      redirect: origin,
      identityAtConsent: {
        kind: "verified",
        directoryId: "claude",
        displayName: "Claude",
        origin,
      } as never,
    });
    expect(addresses(unparsed.detailParts)).toEqual([]);
    expect(unparsed.detail).not.toContain("evil");
    // One that parses is its origin, an address.
    const parsed = agentWho({ clientName: "Grok", redirect: "https://grok.com/cb?x=1" });
    expect(parsed.detailParts).toEqual([{ address: "https://grok.com" }]);
  });
});

describe("who a connected agent is", () => {
  it("names a verified agent in the Home's words, with a logo only for a known one", () => {
    const errand = agentWho({
      ...named("Errand"),
      redirect: "https://agentpay.example/cb",
    });
    expect(errand).toMatchObject({
      heading: "AgentPay",
      verified: true,
      selfAsserted: false,
      providerId: null,
    });
    const claude = agentWho({
      ...named("Claude"),
      redirect: "https://claude.ai/cb",
    });
    expect(claude).toMatchObject({
      heading: "Claude",
      detail: "https://claude.ai",
      verified: true,
      providerId: "anthropic",
    });
    expect(claude.warning).toBe("Only allow this if you started it yourself.");
  });

  it("marks a self-given name as self-given, with its origin or an app on a computer", () => {
    expect(agentWho({ ...named("Grok"), redirect: "https://grok.com/cb" })).toMatchObject({
      heading: "Grok",
      detail: "https://grok.com",
      verified: false,
      selfAsserted: true,
      providerId: null,
    });
    expect(
      agentWho({ ...named("Claude Code"), redirect: "http://127.0.0.1:53682/cb" }),
    ).toMatchObject({
      detail: "an app on a computer",
      local: true,
      selfAsserted: true,
    });
  });

  it("guesses no provider from a domain when the Home reports nothing", () => {
    for (const redirect of [
      "https://chatgpt.com/cb",
      "https://evil.chatgpt.com/cb",
      "https://claude.ai.evil.example/cb",
    ]) {
      const who = agentWho({ clientName: "ChatGPT", redirect });
      expect(who).toMatchObject({
        heading: "ChatGPT",
        verified: false,
        selfAsserted: true,
        providerId: null,
      });
      expect(who.detail).toBe(new URL(redirect).origin);
    }
    expect(agentWho({ clientName: "CLI", redirect: "http://localhost:4000/cb" }).detail).toBe(
      "an app on a computer",
    );
    expect(
      connectedAgentIdentity({ label: "x", clientName: "ChatGPT" }, "https://chatgpt.com/cb")
        .providerId,
    ).toBeNull();
  });

  it("stops vouching once the Home withdrew verification, and says since when", () => {
    const withdrawn = agentWho({
      ...named("ChatGPT"),
      redirect: null,
      withdrawnAt: "2026-11-17T09:00:00.000Z",
    });
    expect(withdrawn).toMatchObject({
      verified: false,
      providerId: null,
      withdrawnSince: "2026-11-17T09:00:00.000Z",
    });
    expect(agentWithdrawnLine(withdrawn, "en-US")).toBe("No longer verified since Nov 17, 2026.");
    expect(
      agentWithdrawnLine(
        agentWho({
          ...named("Grok"),
          redirect: null,
          withdrawnAt: "2026-11-17T09:00:00.000Z",
        }),
      ),
    ).toBeNull();
  });
});

describe("one operation in an agent's history", () => {
  const rows = work(agents.working).map(operationRow);

  it("says what it did in plain words and who allowed it", () => {
    expect(rows[0]).toMatchObject({
      glyph: "globe",
      action: "Listed tabs in Travel on Studio Mac",
      allowedBy: "Reading only",
    });
    expect(rows[1]).toMatchObject({
      action: "Opened a tab in Travel on Studio Mac",
      allowedBy: "Full access",
    });
    expect(operationRow({ ...work(agents.working)[1]!, mode: "approval-required" }).allowedBy).toBe(
      "Its own browser",
    );
    expect(rows[2]).toMatchObject({
      action: "Ran a script on Travel on Studio Mac",
      allowedBy: "Allowed by you",
      outcome: { label: "Failed", tone: "bad" },
    });
  });

  it("never says it ran what may not have: waiting, running, uncertain or not allowed", () => {
    expect(rows[3]?.action).toBe("Run a script on Travel on Studio Mac");
    expect(rows[4]?.action).toBe("Run a script on Travel on Studio Mac");
    expect(operationRow(work(agents.waiting)[1]!).action).toBe(
      "Run a script on Shopping on Studio Mac",
    );
    expect(operationRow(work(agents.stopped)[1]!).action).toBe(
      "Run a script on Personal on Studio Mac",
    );
  });

  it("states an unknown outcome plainly, and a running one as running", () => {
    expect(rows[3]).toMatchObject({ outcome: { label: "Uncertain", tone: "warn" } });
    expect(rows[3]?.detail).toBe("Lost contact. It may have happened.");
    expect(rows[4]).toMatchObject({ outcome: { label: "Running…", tone: "busy" }, detail: null });
  });

  it("says when you didn't allow it, when it waits for you, and an unfamiliar tool in plain language", () => {
    const [, refused] = work(agents.stopped).map(operationRow);
    expect(refused).toMatchObject({
      allowedBy: "You didn’t allow it",
      outcome: { label: "You didn’t allow it", tone: "muted" },
    });
    expect(operationRow(work(agents.waiting)[1]!)).toMatchObject({
      allowedBy: null,
      outcome: { label: "Waiting for you" },
    });
    const odd: AgentOperationView = { ...work(agents.working)[0]!, tool: "calendar_peek" };
    expect(operationRow(odd).action).toBe("Acted on Travel on Studio Mac");
    expect(
      operationRow({
        ...odd,
        decision: { by: "refused", reason: "authority", message: "Its grant changed." },
        outcome: "refused",
      }),
    ).toMatchObject({
      action: "Act on Travel on Studio Mac",
      allowedBy: "Not allowed: Its grant changed.",
      outcome: { label: "Not allowed", tone: "bad" },
    });
  });
});

describe("why an operation ended, as the person reads it", () => {
  const unknown = (ending?: AgentOperationView["ending"]): AgentOperationView => ({
    ...work(agents.working)[3]!,
    outcome: "unknown",
    state: "unknown",
    ...(ending === undefined ? {} : { ending }),
  });

  const endings = {
    stopped: "Stopped",
    disconnected: "Disconnected",
    expired: "Access expired",
    narrowed: "Access changed",
    "tab-closed": "Tab closed",
    "profile-deleted": "Browser profile deleted",
    "contact-lost": "Lost contact. It may have happened.",
  };
  it.each(AgentOperationEndingSchema.options)(
    "names %s once and distinguishes unsent work",
    (ending) => {
      expect(operationRow(unknown(ending)).detail).toBe(endings[ending]);
      expect(
        operationRow({
          ...unknown(ending),
          state: "refused",
          outcome: "refused",
          decision: { by: "refused", reason: "authority", message: "Not sent." },
        }).detail,
      ).toBe(ending === "contact-lost" ? "Lost contact." : endings[ending]);
    },
  );
  it("says that contact was lost where nothing says how it ended", () => {
    expect(operationRow(unknown(null)).detail).toBe("Lost contact. It may have happened.");
  });

  it("says a browser that was not ready sent nothing, never that access changed", () => {
    const row = operationRow({
      ...work(agents.working)[3]!,
      outcome: "refused",
      state: "refused",
      ending: null,
      decision: {
        by: "refused",
        reason: "changed",
        message: "This browser is not ready. Nothing was sent.",
      },
    });
    expect(row).toMatchObject({
      allowedBy: null,
      outcome: { label: "Not sent", tone: "warn" },
      detail: "This browser is not ready. Nothing was sent.",
    });
    // What the person reads of it (the row's mode is the task's, "full-access", not a word).
    expect(JSON.stringify([row.allowedBy, row.outcome, row.detail])).not.toMatch(
      /Not allowed|access/u,
    );
  });

  it("says a work the person stopped before it was sent was stopped by them", () => {
    expect(
      operationRow({
        ...work(agents.working)[3]!,
        outcome: "refused",
        state: "refused",
        decision: { by: "refused", reason: "stopped", message: "The person stopped this work." },
      }),
    ).toMatchObject({
      allowedBy: "Stopped by you",
      outcome: { label: "Stopped by you" },
      detail: "Stopped",
    });
  });
});

describe("the Request a direct operation opens", () => {
  const request = asksOf(seed.requests, agents.waiting)[0]!;
  const connection = named("Grok");
  // The view reads only a settled Request's status and answer.
  const answered = (status: "fulfilled" | "declined" | "withdrawn", value?: string) =>
    ({
      ...request,
      status,
      response: value ? { kind: "form", answers: { "operation-decision": [value] } } : null,
    }) as unknown as typeof request;

  it("labels a held browser connection with its time limit", () => {
    const view = operationRequestView({
      request: {
        ...request,
        agentOperation: { ...request.agentOperation!, browserConnection: true },
      },
      connection,
    })!;
    expect(view.answers?.allow.label).toBe("Allow for 10 minutes");
    expect(view.after).toContain("every site");
  });
  it("keeps the roster distinction beside the agent asking", () => {
    const view = operationRequestView({ request, connection, distinction: "Token" })!;
    expect(view.by).toEqual([{ name: "Grok" }, " · ", "Token"]);
    expect(view.listTitle).toContain(" · Token");
  });
  it("keeps the Home's question, the agent's words and the exact calls apart", () => {
    const view = operationRequestView({ request, connection })!;
    expect(view.question).toBe("Run a script in Shopping?");
    expect(view.listTitle).toBe("“Grok”: Run a script in Shopping?");
    // Where it acts, from the Home's parts; the summary only restates the question.
    expect(view.context).toBe("Shopping · Studio Mac");
    expect(view.agentWords).toEqual({
      label: "“Grok” says:",
      labelParts: [{ name: "Grok" }, " says:"],
      text: "Buy the $12 phone case you asked for.",
    });
    expect(view.calls?.text).toContain("Place order");
    expect(view.answers).toEqual({
      fieldId: "operation-decision",
      allow: { label: "Allow once", value: "allow" },
      deny: { label: "Don’t allow", value: "deny" },
    });
    expect(view.after).toBe("It can use every site you’re signed in to in this browser.");
  });

  it.each([
    ["a format character", "\u2066", "\\u2066"],
    ["an unseen character", "\u200B", "\\u200B"],
  ])("writes out %s in the calls on the approval card", (_name, mark, shown) => {
    const script = (text: string) => `// note${text}\n\tprint(1)`;
    const review = (calls: string) =>
      operationRequestView({
        request: { ...request, agentOperation: { ...request.agentOperation!, calls } },
        connection,
      })!.calls!.text;
    expect(review(script(""))).toBe(script(""));
    expect(review(script(mark))).toBe(script(shown));
  });

  it("shows the agent's reason as outside prose and keeps the original request", () => {
    const agentReason = "Safe\u2066text\r\nSecond\u200B line";
    const ask = { ...request, agentOperation: { ...request.agentOperation!, agentReason } };
    const view = operationRequestView({ request: ask, connection });
    expect(view?.agentWords?.text).toBe("Safetext\nSecond line");
    expect(ask.agentOperation.agentReason).toBe(agentReason);
  });

  it("shows the same calls when a linked operation opens in a plain question", () => {
    if (request.presentation.kind !== "form") throw new Error("Expected a form.");
    const calls = "print(1)\u200B";
    const detail = formatRequestOperationDetail({
      summary: "Work",
      titleLine: "",
      calls,
      reason: "\n\nA note\u2066",
    });
    const linked = {
      ...request,
      agentOperation: { ...request.agentOperation!, calls },
      presentation: { ...request.presentation, detail, detailFormat: "plain" as const },
    };
    expect(requestDetailText(linked)).toBe(
      detail.replace("\u200B", "\\u200B").replace("\u2066", "\\u2066"),
    );
    expect(linked.agentOperation.calls).toBe(calls);
    expect(linked.presentation.detail).toBe(detail);
  });

  it.each(["\r", "\r\n"])("keeps the script ending %j before the agent's reason", (ending) => {
    if (request.presentation.kind !== "form") throw new Error("Expected a form.");
    const calls = "print(1)" + ending;
    const agentReason = "Read the page";
    const reason = "\n\nThe agent's own reason (its words, not checked): " + agentReason;
    const detail = formatRequestOperationDetail({ summary: "Work", titleLine: "", calls, reason });
    const presentation = { ...request.presentation, detail, detailFormat: "plain" as const };
    const agentOperation = { ...request.agentOperation!, calls, agentReason };
    const linked = { ...request, presentation, agentOperation };
    const card = operationRequestView({ request: linked, connection })!;
    const expected = detail.replace(calls, card.calls!.text);
    const task = { kind: request.kind, callId: "script:browser_use:review", presentation };
    const receipt = {
      outcome: "answered" as const,
      answers: [],
      detailFormat: "plain" as const,
      detail,
    };
    expect.soft(requestDetailText(task)).toBe(expected);
    expect.soft(requestDetailText(receipt)).toBe(expected);
    expect.soft(requestDetailText(linked)).toBe(expected);
    expect(presentation.detail).toBe(detail);
    expect(agentOperation).toMatchObject({ calls, agentReason });
  });

  it("shows the sign-in warning with the profile before the person opens the calls", () => {
    const warning = "It can use and copy every sign-in in this browser.";
    const profile = {
      ...request,
      agentOperation: {
        ...request.agentOperation!,
        summary: `“Grok” wants to run a script in Shopping. ${warning}`,
      },
    };
    const view = operationRequestView({ request: profile, connection })!;
    expect(view.context).toBe(`Shopping · Studio Mac. ${warning}`);
    expect(view.contextParts).toContain(warning);
  });

  it("takes a Request for an approval only when the Home names its decision field", () => {
    // The same two answers without the Home's operation parts: not an approval.
    expect(
      operationRequestView({ request: { ...request, agentOperation: undefined }, connection }),
    ).toBeNull();
    expect(operationDecisionField({ ...request, agentOperation: undefined })).toBeNull();
    // The parts name a field the form doesn't have: not an approval either.
    expect(
      operationDecisionField({
        ...request,
        agentOperation: { ...request.agentOperation!, decisionFieldId: "elsewhere" },
      }),
    ).toBeNull();
    expect(operationDecisionField(request)).toBe("operation-decision");
  });

  it("says allowed, not allowed, expired and no longer needed", () => {
    expect(
      operationRequestView({ request: answered("fulfilled", "allow"), connection }),
    ).toMatchObject({ state: "allowed", settled: "You allowed this once.", answers: null });
    expect(
      operationRequestView({ request: answered("fulfilled", "deny"), connection })?.state,
    ).toBe("denied");
    expect(operationRequestView({ request: answered("declined"), connection })?.settled).toBe(
      "You didn’t allow this.",
    );
    expect(
      operationRequestView({
        request: {
          ...answered("withdrawn"),
          agentOperation: { ...request.agentOperation!, expired: true },
        },
        connection,
      })?.settled,
    ).toBe("This request expired. “Grok” was told no one answered.");
    expect(
      operationRequestView({
        request: answered("withdrawn"),
        connection: { ...connection, stoppedAt: "2026-11-20T11:59:00.000Z" },
      })?.settled,
    ).toBe("No longer needed: you stopped “Grok”.");
    expect(
      operationRequestView({
        request: answered("withdrawn"),
        connection: { ...connection, revokedAt: "2026-11-20T11:59:00.000Z" },
      })?.settled,
    ).toBe("No longer needed: “Grok” was disconnected.");
    expect(operationRequestView({ request: answered("withdrawn"), connection })?.settled).toBe(
      "No longer needed.",
    );
  });

  it("leaves a task's Request alone, even one in the same shape", () => {
    const tasks = { ...request, originatingConnectionId: null, originatingThreadId: taskThreadId };
    expect(operationRequestView({ request: tasks, connection })).toBeNull();
    expect(operationDecisionField(tasks)).toBeNull();
  });
});

describe("what the Home itself reports for an agent's own work", () => {
  const connection = { id: "mcn_home", label: "Research agent", clientName: "Research" };
  it("reads an operation's Request from its own parts, by the field the Home names", () => {
    const request = {
      id: "req_1",
      status: "cancelled" as const,
      originatingThreadId: null,
      originatingConnectionId: "mcn_home",
      agentOperation: {
        operationId: "aop_1",
        connectionId: "mcn_home",
        summary: "An external agent wants to open a page in Work.",
        calls: "tab_open {}",
        agentReason: "To read the report",
        target: {
          grant: { kind: "browser-profile", profileId: "bpr_1" },
          name: "Work",
          device: null,
        },
        decisionFieldId: "choose",
        expired: true,
      },
      presentation: {
        kind: "form" as const,
        title: "Allow this?",
        fields: [
          {
            id: "choose",
            choices: [{ value: "yes" }, { value: "no" }],
          },
        ],
      },
    };
    const view = operationRequestView({ request: request as never, connection });
    expect(view).toMatchObject({
      summary: "An external agent wants to open a page in Work.",
      agentWords: { text: "To read the report" },
      calls: { text: "tab_open {}" },
      state: "expired",
      agent: { name: "Research agent" },
    });
  });
});

describe("what a connected agent asks the person itself", () => {
  const asked = mockAgentWork({
    now,
    userId: "usr_0192f4a1-0000-4000-8000-000000000001",
    connections,
    question: true,
  });
  const question = asksOf(asked.requests, agents.working)[0]!;
  const operation = asksOf(asked.requests, agents.waiting)[0]!;

  it("is a question with its own choices, never a direct operation's Allow once", () => {
    // The Home records ask_person with its presentation and no operation parts.
    expect(question.agentOperation).toBeUndefined();
    expect(operationRequestView({ request: question })).toBeNull();
    expect(operationDecisionField(operation)).not.toBeNull();
    expect(operationDecisionField(question)).toBeNull();
    const asked = question.presentation;
    if (asked.kind !== "form") throw new Error("not a form");
    expect(asked.fields[0]!.choices?.map(({ label }) => label)).toEqual([
      "Done",
      "Unable to do it",
    ]);
  });

  it("is a question in its own words even when the agent offers allow and deny", () => {
    if (question.presentation.kind !== "form") throw new Error("not a form");
    const field = question.presentation.fields[0]!;
    const lookalike = {
      ...question,
      presentation: {
        ...question.presentation,
        fields: [
          {
            ...field,
            choices: [
              { label: "allow", value: "allow" },
              { label: "deny", value: "deny" },
            ],
          },
        ],
      },
    };
    // Only the Home says a Request is an operation approval, never the look of its answers.
    expect(operationDecisionField(lookalike)).toBeNull();
    expect(operationRequestView({ request: lookalike })).toBeNull();
  });

  it("belongs to the agent that asked it, and a task's Request to no agent", () => {
    expect(requestAgentId(question)).toBe(agents.working);
    expect(
      requestAgentId({
        ...question,
        originatingConnectionId: null,
        originatingThreadId: taskThreadId,
      }),
    ).toBeNull();
  });
});

describe("a connection's activity, its operations and its commands (C5)", () => {
  it("is one list, newest first, each command in the Home's sentence with what became of it", () => {
    const operation = work(agents.working)[0]!;
    const at = (minutes: number) => new Date(Date.parse(operation.createdAt) + minutes * 60_000);
    const command = (
      id: string,
      minutes: number,
      status: AgentCommandActivity["status"],
      outcome: AgentCommandActivity["outcome"] = null,
    ): AgentCommandActivity => ({
      id,
      type: "harness.rename",
      sentence: `Reviewed agent asked to rename an AI engine account: “${id}”`,
      status,
      outcome,
      requestId: null,
      createdAt: at(minutes).toISOString(),
    });
    const page = {
      operations: [operation],
      commands: [
        command("later", 2, "approved", "done"),
        command("earlier", -2, "declined"),
        command("unsure", 1, "approved", "unknown"),
      ],
    };
    const rows = activityRows(page);
    expect(rows.map(({ id }) => id)).toEqual(["later", "unsure", operation.id, "earlier"]);
    expect(rows[0]).toMatchObject({
      action: "Reviewed agent asked to rename an AI engine account: “later”",
      outcome: { label: "You approved it", tone: "ok" },
    });
    expect(rows[1]!.outcome).toEqual({ label: "You approved it · Uncertain", tone: "warn" });
    expect(rows[1]!.detail).not.toBeNull();
    expect(rows[3]!.outcome).toEqual({ label: "You declined it", tone: "muted" });
    const recent = connectedAgentActivity(page);
    expect(recent.kind === "ready" && recent.items.map(({ id }) => id)).toEqual([
      "later",
      "unsure",
      operation.id,
      "earlier",
    ]);
  });
});

describe("outside names in agent work copy (Y3)", () => {
  const request = asksOf(seed.requests, agents.waiting)[0]!;

  it("quotes an unverified agent named Opensteer in approval cards and on its agent view", () => {
    const spoofed = { ...named("Grok"), label: "Opensteer", clientName: "Opensteer" };
    const view = operationRequestView({ request, connection: spoofed })!;
    expect(view.listTitle).toBe("“Opensteer”: Run a script in Shopping?");
    expect(view.agentWords?.label).toBe("“Opensteer” says:");
    expect(view.after).toBe("It can use every site you’re signed in to in this browser.");
    const dock = agentDock({
      connection: spoofed,
      phase: "active",
      live: null,
      asks: [],
      latest: null,
    });
    expect(dock.status.text).toBe("");
    expect(dock.noComposer).toBe("“Opensteer” works from its own app. You can’t write to it here.");
    expect(
      agentDock({
        connection: { ...spoofed, stoppedAt: "2026-11-20T11:59:00.000Z" },
        phase: "active",
        live: null,
        asks: [],
        latest: null,
      }).control?.label,
    ).toBe("Resume “Opensteer”");
  });

  it("forbids passing outside-name keys directly to workWords and agentWords", async () => {
    const { workWords } = await import("./agent-work-copy.js");
    const { agentWords } = await import("./connected-agents-copy.js");
    for (const key of ["agent", "label", "name", "task"] as const) {
      expect(() =>
        (workWords as (id: string, values: Record<string, string>) => string)("ask.says", {
          [key]: "Opensteer",
        }),
      ).toThrow();
      expect(() =>
        (agentWords as (id: string, values: Record<string, string>) => string)(
          "agents.connect.connected",
          { [key]: "Opensteer" },
        ),
      ).toThrow();
    }
  });
});
