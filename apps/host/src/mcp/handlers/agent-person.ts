import { parseSignInSite } from "../../browser/sign-in-admission.js";
import {
  OpensteerError,
  formatReferenceLink,
  hiddenTarget,
  agentGrantAllows,
  refused,
  sameOwner,
  tabWorkOwner,
  type RequestId,
} from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import type { AgentWorkService } from "../../agent-work/agent-work-service.js";
import type { BrowserService } from "../../browser/browser-service.js";
import type { TabServicePort } from "../../tabs/ports.js";
import type { SavedLoginService } from "../../browser/saved-logins.js";
import type { ConnectionCaller } from "../agent-caller.js";
import { directResult } from "./direct.js";
import type { ToolCall } from "./types.js";

/** The same form is presented on every client. Only a Run can receive attachments.
 * Connected agents retain fixed choices unless they explicitly allow another answer. */
export function questionFields(
  questions: ToolCall<"ask_person">["input"]["questions"],
  kind: ToolCall<"ask_person">["caller"]["kind"],
) {
  return questions.map((question, index) => ({
    ...(question.options === undefined
      ? {}
      : {
          choices: question.options.map(({ description, label }) => ({
            ...(description === undefined ? {} : { description }),
            label,
            value: label,
          })),
        }),
    custom: question.custom ?? (kind !== "connection" || question.options === undefined),
    id: `question_${index + 1}`,
    multiSelect: question.multiSelect === true,
    prompt: question.question,
    secret: false,
    // A Run hears the answer as task input, which carries the person's files;
    // a trigger or watch has no Run to hand them to.
    ...(kind === "run" && (question.options === undefined || question.custom !== false)
      ? { attachments: true as const }
      : {}),
  }));
}

function tabRefusal() {
  return hiddenTarget("This tab is unavailable to this connected agent.", "forbidden");
}

interface AgentPersonOptions {
  readonly agentWork: AgentWorkService;
  readonly browser: Pick<BrowserService, "signInTarget">;
  readonly tabs: Pick<TabServicePort, "connectionTab">;
  readonly logins: Pick<SavedLoginService, "useAgentCredential" | "replayAgentCredential">;
  readonly store: Pick<
    OpensteerStore,
    "database" | "requests" | "admitExecution" | "requireSelfDeviceId"
  >;
}

type CredentialResult = {
  readonly loginStatus?: string;
  readonly loginRef?: string;
  readonly cardStatus?: string;
  readonly cardRef?: string;
  readonly reason?: string;
};

function matchesSite(url: string | null | undefined, site: string): boolean {
  if (!url) return false;
  try {
    return parseSignInSite(url) === site;
  } catch {
    return false;
  }
}

export class AgentPersonTools {
  readonly #options: AgentPersonOptions;
  constructor(options: AgentPersonOptions) {
    this.#options = options;
  }

  async credentials(
    call: (ToolCall<"saved_login_request"> | ToolCall<"card_request">) & {
      readonly caller: ConnectionCaller;
    },
    credential: "login" | "card",
  ) {
    const { caller, input, operationKey } = call;
    if (!input.tabId)
      throw refused(
        "bad_request",
        "Pass tabId for the browser tab showing the site's sign-in form.",
      );
    const tabId = input.tabId;
    const tab = await this.#options.tabs
      .connectionTab({ kind: "connection", caller }, tabId)
      .catch((error: unknown) => {
        if (
          error instanceof OpensteerError &&
          !error.reason &&
          ["not_found", "forbidden"].includes(error.code)
        )
          throw tabRefusal();
        throw error;
      });
    // A credential fills only the person's own page or one this agent opened, never a page some
    // other work opened.
    if (
      tab.kind !== "page" ||
      !tab.profileId ||
      (tab.openedBy !== "person" &&
        !sameOwner(tabWorkOwner(tab.openedBy), {
          kind: "agent",
          connectionId: caller.connectionId,
        }))
    )
      throw tabRefusal();
    const target = await this.#options.browser
      .signInTarget({ ownerId: caller.userId, tabId })
      .catch(() => null);
    if (
      !target?.live ||
      target.profileId !== tab.profileId ||
      target.tabGeneration !== tab.generation ||
      !agentGrantAllows(
        caller.grant,
        {
          kind: "browser-profile",
          profileId: target.profileId,
        },
        "read-write",
      )
    )
      throw tabRefusal();

    const site = parseSignInSite(input.site);
    if (!matchesSite(target.tabUrl, site))
      throw refused("bad_request", "Open the site's form in this tab before requesting Passwords.");
    const profileId = target.profileId;
    const device = target.computer
      ? {
          id: await this.#options.store.requireSelfDeviceId(target.computer.runnerId),
          name: target.computer.name,
        }
      : null;
    const tool = credential === "login" ? "saved_login_request" : "card_request";
    return directResult(
      await this.#options.agentWork.run<CredentialResult>({
        ownerUserId: caller.userId,
        agentConnectionId: caller.connectionId,
        operationKey,
        tool,
        input,
        target: {
          grant: { kind: "browser-profile", profileId },
          name: target.profileName ?? "Browser profile",
          device,
        },
        targetGeneration: String(tab.generation),
        effect: "read",
        calls: JSON.stringify({ tool, tabId, site: input.site }),
        reason: input.reason,
        passwordsApproval: true,
        timeoutMs: 15 * 60_000,
        replay: async (row) => {
          const ready = await this.#options.logins.replayAgentCredential(row.id);
          if (ready) return ready;
          const status = row.resultSummary?.status;
          const reason =
            typeof row.resultSummary?.reason === "string" ? row.resultSummary.reason : undefined;
          return {
            ...(credential === "login"
              ? { loginStatus: status === "declined" ? status : "unavailable" }
              : { cardStatus: status === "declined" ? status : "unavailable" }),
            ...(status === "ready" ? { reason: "expired" } : reason ? { reason } : {}),
          };
        },
        execute: async (context) => {
          await context.recheck();
          const authorized = async (expectedGeneration: number) => {
            try {
              const execution = await this.#options.store.admitExecution({
                ownerUserId: caller.userId,
                subject: { kind: "binding", bindingId: context.bindingId },
              });
              if (execution.agentConnection?.grantRevision !== context.grantRevision) return false;
              const live = await this.#options.browser.signInTarget({
                ownerId: caller.userId,
                agentBindingId: context.bindingId,
                tabId,
                sessionId: target.sessionId,
              });
              return (
                live?.live === true &&
                live.profileId === profileId &&
                live.tabGeneration === expectedGeneration &&
                matchesSite(live.tabUrl, site)
              );
            } catch {
              return false;
            }
          };
          const result = await this.#options.logins.useAgentCredential({
            credential,
            target,
            ownerId: caller.userId,
            reason: input.reason,
            site: input.site,
            scope: {
              bindingId: context.bindingId,
              connectionId: context.connectionId,
              generation: context.generation,
              operationId: context.operationId,
              grantRevision: context.grantRevision,
              profileId,
              tabGeneration: tab.generation,
              signal: context.signal,
              authorized,
            },
          });
          if (result.status === "ready") {
            if (!(await authorized(tab.generation))) throw tabRefusal();
            return "loginRef" in result
              ? { loginStatus: "ready" as const, loginRef: result.loginRef }
              : { cardStatus: "ready" as const, cardRef: result.cardRef };
          }
          return {
            ...(credential === "login"
              ? { loginStatus: result.status }
              : { cardStatus: result.status }),
            ...("reason" in result ? { reason: result.reason } : {}),
          };
        },
        summarize: (result) => ({
          status: result.loginStatus ?? result.cardStatus,
          ...(result.reason ? { reason: result.reason } : {}),
        }),
      }),
    );
  }

  async question(call: ToolCall<"ask_person"> & { readonly caller: ConnectionCaller }) {
    const { caller, input, operationKey, hold } = call;
    const question = input.questions[0];
    if (input.questions.length !== 1 || !question || question.multiSelect)
      throw refused("bad_request", "Ask one question with a single answer.");
    const {
      taskId: _taskId,
      operationId: _id,
      operationKey: _key,
      ...argumentsForOperation
    } = input;
    const answer = async (requestId: RequestId | null) => {
      const request = requestId && (await this.#options.store.requests.get(requestId));
      const answer =
        request && request.status === "fulfilled" && request.response?.kind === "form"
          ? request.response.answers.question_1?.[0]
          : undefined;
      return {
        ...(requestId ? { requestId, link: formatReferenceLink(requestId, "Request") } : {}),
        ...(answer === undefined ? { next: "The question closed without an answer." } : { answer }),
      };
    };
    return directResult(
      await this.#options.agentWork.run({
        ownerUserId: caller.userId,
        agentConnectionId: caller.connectionId,
        operationKey,
        ...(hold === false ? { hold } : {}),
        tool: "ask_person",
        input: argumentsForOperation,
        target: null,
        targetName: "The person",
        effect: "read",
        calls: JSON.stringify(argumentsForOperation),
        question: async () => {
          const { label } = await this.#options.store.database
            .selectFrom("agentConnections")
            .select("label")
            .where("userId", "=", caller.userId)
            .where("id", "=", caller.connectionId)
            .executeTakeFirstOrThrow();
          const quote = [input.title, input.detail]
            .filter(Boolean)
            .join("\n\n")
            .split("\n")
            .map((line) => "> " + line)
            .join("\n");
          return {
            kind: "form",
            title: `Connected agent ${label} asks`.slice(0, 200),
            detail: (
              "Enter passwords and codes only in the page.\n\nThe agent wrote:\n\n" + quote
            ).slice(0, 20_000),
            fields: questionFields(input.questions, caller.kind),
          };
        },
        execute: (context) => answer(context.requestId),
        replay: (row) => answer(row.requestId),
        summarize: (result) => ({
          answers: "answer" in result && result.answer !== undefined ? 1 : 0,
        }),
      }),
    );
  }
}
