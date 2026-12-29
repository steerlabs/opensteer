import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { chromium } from "playwright-core";
import {
  BrowserRuntime,
  BrowserRuntimeServer,
  Ed25519AttachTicketVerifier,
  pageWithTarget,
  type LaunchedBrowser,
} from "../packages/browser-runtime-core/src/index.js";
import { type BrowserAttachPublicKey } from "../packages/protocol/src/browser.js";
import { PlaywrightChromiumLauncher } from "../apps/browser-runtime/src/browser/playwright-launcher.js";
import { BrowserModuleRelay } from "../packages/runner-client/src/browser-relay.js";
import { LocalBrowserRuntimeBridge } from "../packages/runner-client/src/browser-bridge.js";
import {
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from "../apps/host/src/mcp/mcp-sdk-client.test-support.js";
import { AgentWorkService } from "../apps/host/src/agent-work/agent-work-service.js";
import { AgentConnectionStore, agentWorkBinding } from "../packages/database/src/index.js";
import { NotificationStore } from "../packages/database/src/notification-store.js";
import {
  type AgentGrant,
  AgentOperationIdSchema,
  BrowserSurfaceIdSchema,
  createId,
  requestOperationCallsHeading,
  requestOperationCallsMaxLength,
  requestTextMaxLength,
  type Request,
} from "../packages/core/src/index.js";
import { z } from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  startPrivateMachineHost,
} from "../apps/host/src/runtime/private-machine-host.test-support.js";
import {
  credentialHash,
  connectionCredentialPrefix,
} from "../apps/host/src/mcp/connections/connection-authenticator.js";
import { mcpResourcePath } from "../apps/host/src/mcp/connections/connection-oauth.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import { startBrowserRuntime } from "../apps/host/src/browser/browser-runtime.test-support.js";
import {
  passwordFixture,
  startPasswordsAuthority,
} from "../apps/host/src/browser/passwords-authority.test-support.js";

const tabOutput = z
  .tuple([z.object({ type: z.literal("text"), text: BrowserSurfaceIdSchema })])
  .rest(z.unknown());

async function startAgentPersonFixture(options: { readonly agentOperationHoldMs?: number } = {}) {
  const database = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
  const close: (() => Promise<unknown>)[] = [() => database.drop()];
  const notices = new Map<
    Request["kind"],
    (
      reaction: Extract<
        import("../packages/database/src/personal-mutation.js").PersonalCommitReaction,
        { type: "requestChanged" }
      >,
    ) => void
  >();
  const dispose = async () => {
    for (const fn of close.reverse()) await fn().catch(() => undefined);
  };
  try {
    const site = await signInFixture();
    close.push(site.close);
    const scratch = await mkdtemp(join(tmpdir(), "opensteer-agent-person-"));
    close.push(() => rm(scratch, { recursive: true, force: true }));
    const launcher = new PlaywrightChromiumLauncher({
      executablePath: chromium.executablePath(),
      headless: true,
      chromiumSandbox: false,
      args: [
        "--no-proxy-server",
        "--host-resolver-rules=MAP passwords-fixture.test 127.0.0.1, MAP other-fixture.test 127.0.0.1",
      ],
    });
    let chromiumBrowser: LaunchedBrowser | undefined;
    let keys: readonly BrowserAttachPublicKey[] = [];
    let passwords: Awaited<ReturnType<typeof startPasswordsAuthority>> | undefined;
    const runtimeId = "browser-runtime-integration";
    const runtime = new BrowserRuntime({
      runtimeId,
      launcher: {
        localProfiles: launcher.localProfiles,
        launch: async (request, signal) => {
          chromiumBrowser = await launcher.launch(request, signal);
          return chromiumBrowser;
        },
      },
      localProfiles: { root: join(scratch, "profiles") },
      sessionFilesRoot: join(scratch, "files"),
      ticketVerifier: await Ed25519AttachTicketVerifier.create({
        replayLedgerPath: join(scratch, "private", "replay.json"),
        resolvePublicKey: (id) => keys.find((key) => key.keyId === id)?.publicKeyPem ?? null,
      }),
      loginAuthority: {
        probe: async () => "has-login",
        authorize: async () => ({ kind: "ended", outcome: { kind: "expired" } }),
        end: async () => undefined,
        fill: async () => "expired",
        fillReference: async ({ loginRef, field, targetId, lease }) => {
          const value = passwords?.releasedLogin(loginRef, field);
          if (!value || !chromiumBrowser) return "expired";
          const page = await pageWithTarget(
            chromiumBrowser.context.pages(),
            targetId,
            1_000,
            (entry) => !entry.isClosed(),
          );
          if (!page || new URL(page.url()).origin !== site.origin) return "wrong-site";
          const cdp = await page.agentCdp();
          try {
            lease.throwIfAborted();
            await cdp.send("Input.insertText", { text: value });
            return "filled";
          } finally {
            await cdp.detach();
          }
        },
      },
    });
    const bridgeToken = randomBytes(32).toString("base64url");
    const runtimeServer = new BrowserRuntimeServer({
      runtime,
      port: 0,
      relayBridge: {
        token: bridgeToken,
        updateAttachKeys: (next) => {
          keys = next;
        },
      },
    });
    close.push(() => runtimeServer.close());
    const address = await runtimeServer.start();
    const runtimeRelay = new BrowserModuleRelay(
      new LocalBrowserRuntimeBridge({
        runtimeId,
        bridgeToken,
        url: new URL(`http://${address.host}:${address.port}`),
      }),
    );
    const host = await startPrivateMachineHost(database.url, {
      ...options,
      onPersonalReaction: (reaction) => {
        if (reaction.type === "requestChanged" && reaction.status === "pending")
          notices.get(reaction.kind)?.(reaction);
      },
    });
    close.push(() => host.close());
    const mac = await connectCallerMachine(host, {
      name: "Passwords Mac",
      environmentId: host.ownerEnvironmentId,
      loginFill: true,
      token: host.hostingRunnerEnrollmentToken,
      integrations: { platform: "darwin", protocolVersion: 5, passwordSignIn: 2, cardUse: 1 },
      browser: {
        runtimeId,
        wireVersion: 2,
        cdpBoundary: 1,
        sharedControl: 1,
        tabRestoreVersion: 1,
        surfaceState: 1,
        signIn: { version: 3 },
        cardFill: 1,
        localProfileStorage: runtime.localProfileStorage!,
      },
    });
    close.push(() => mac.close());
    const witnessed: boolean[] = [];
    const authority = (passwords = await startPasswordsAuthority(
      host.hostPort,
      mac.primary,
      async (operationId) => {
        const witness = await host.store.database
          .selectFrom("requests")
          .innerJoin("agentOperations", "agentOperations.requestId", "requests.id")
          .select("requests.status")
          .where(sql<boolean>`requests.payload @> ${JSON.stringify({ operationId })}::jsonb`)
          .where("agentOperations.state", "=", "handed-off")
          .executeTakeFirst();
        witnessed.push(witness?.status === "pending");
      },
    ));
    close.push(() => authority.close());
    let loseOpenReply: { url: string; requestId?: string; observed: boolean } | undefined;
    const browser = await startBrowserRuntime(host.hostPort, "existing-main", {
      primary: mac.primary,
      runtimeRelay: {
        detach: () => runtimeRelay.detach(),
        async handleFrame(frame, binary) {
          if (!binary && loseOpenReply) {
            const command = z
              .object({
                type: z.literal("browser.client-message"),
                message: z.object({
                  type: z.literal("cdp.command"),
                  requestId: z.string(),
                  command: z.object({
                    method: z.literal("Opensteer.openTab"),
                    parameters: z.object({ url: z.literal(loseOpenReply.url) }),
                  }),
                }),
              })
              .safeParse(JSON.parse(frame.toString()));
            if (command.success) loseOpenReply.requestId = command.data.message.requestId;
          }
          await runtimeRelay.handleFrame(frame, binary);
        },
        attach: (stream) =>
          runtimeRelay.attach({
            ...stream,
            async send(frame, binary) {
              if (!binary && loseOpenReply?.requestId) {
                const response = z
                  .object({
                    type: z.literal("browser.server-message"),
                    message: z.object({
                      type: z.literal("cdp.result"),
                      requestId: z.literal(loseOpenReply.requestId),
                      result: z.object({ tabId: BrowserSurfaceIdSchema }),
                    }),
                  })
                  .safeParse(JSON.parse(frame.toString()));
                if (response.success) {
                  loseOpenReply.observed = true;
                  await browser.close();
                  return;
                }
              }
              await stream.send(frame, binary);
            },
          }),
      },
      keepAlive: true,
    });
    close.push(() => browser.close());
    const profile = await host.store.createBrowserProfile({
      ownerId: host.ownerId,
      homeRunnerId: browser.runnerId,
      idempotencyKey: "work",
      name: "Work",
    });
    const endpoint = new URL(mcpResourcePath, host.origin);
    const transcript: unknown[] = [];
    const connection = new AgentConnectionStore(host.store.database);
    const connectAgent = async (bearer: string, resumeQuestions = false) => {
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization: "Bearer " + bearer } },
      });
      let receive: typeof transport.onmessage;
      Object.defineProperty(transport, "onmessage", {
        get: () => receive,
        set: (receiver: typeof transport.onmessage) => {
          receive = (message) => {
            transcript.push(message);
            receiver?.(message);
          };
        },
      });
      const client = new Client({ name: "external-agent", version: "1" });
      close.push(() => client.close());
      await client.connect(transport as unknown as Transport);
      return async (name: string, args: Record<string, unknown>) => {
        const context = new Error(
          `MCP ${name} (${args.operationKey ?? "no operation key"}) did not return`,
        );
        const send = (input: Record<string, unknown>) =>
          client.callTool({ name, arguments: input }).catch((error: unknown) => {
            context.cause = error;
            throw context;
          });
        const first = await send(args);
        if (!resumeQuestions || args.operationId) return first;
        const reply = first.structuredContent as Record<string, unknown> | undefined;
        if (name === "ask_person" && args.operationKey === "ask") {
          expect(reply).toMatchObject({
            status: "pending",
            operationId: expect.stringMatching(/^aop_/u),
            requestId: expect.stringMatching(/^req_/u),
            next: expect.stringContaining(
              `${new URL(host.origin).origin}/?ask=${reply?.requestId}`,
            ),
          });
        }
        if (reply?.status !== "pending") return first;
        return send({ ...args, operationId: AgentOperationIdSchema.parse(reply.operationId) });
      };
    };
    type AgentCall = Awaited<ReturnType<typeof connectAgent>>;
    const refusedOrDisconnected = (result: ReturnType<AgentCall>) =>
      result.then(
        (reply) => reply.isError === true,
        (error: unknown) => {
          if (
            z
              .object({
                cause: z.object({ cause: z.object({ code: z.literal("UND_ERR_SOCKET") }) }),
              })
              .safeParse(error).success
          )
            return true;
          throw error;
        },
      );
    const owner = { headers: host.ownerHeaders };
    /** The call's Request, opened as the asking agent's own: its connection's, in no task. */
    const pending = async (
      kind: Request["kind"],
      invoke: () => ReturnType<AgentCall>,
      connectionId: string,
    ) => {
      const shown =
        Promise.withResolvers<Parameters<NonNullable<ReturnType<typeof notices.get>>>[0]>();
      notices.set(kind, shown.resolve);
      // A pending answer can reach the client after the notice reaches the person.
      // For races against a *held* operation, wait until the follow-up has entered the Home.
      const resumed =
        kind === "person.question" ? vi.spyOn(AgentWorkService.prototype, "run") : null;
      const result = invoke();
      const reaction = await Promise.race([
        shown.promise.then(async (notice) => {
          if (resumed)
            await vi.waitFor(
              () => {
                expect(
                  resumed.mock.calls.some(
                    ([operation]) =>
                      operation.agentConnectionId === connectionId && operation.hold !== false,
                  ),
                ).toBe(true);
              },
              { timeout: 10_000 },
            );
          return notice;
        }),
        result.then((response) => {
          throw new Error("Call ended before opening its Request: " + JSON.stringify(response));
        }),
      ]).finally(() => {
        resumed?.mockRestore();
        notices.delete(kind);
      });
      const { requestId } = reaction;
      const row = await host.store.database
        .selectFrom("requests")
        .selectAll()
        .where("id", "=", requestId)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        originatingThreadId: null,
        originatingConnectionId: connectionId,
      });
      return { reaction, requestId, expectedRevision: row.revision, row, result };
    };

    return {
      site,
      host,
      authority,
      witnessed,
      browser,
      profile,
      endpoint,
      transcript,
      connection,
      connectAgent,
      refusedOrDisconnected,
      owner,
      pending,
      close,
      /** The pages open in the Home's own Chromium. */
      chromiumPages: () => chromiumBrowser?.context.pages() ?? [],
      setLoseOpenReply: (value: { url: string; requestId?: string; observed: boolean }) => {
        loseOpenReply = value;
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "lets a selected browser agent ask the person, fill approved Passwords, and lose the reference on Disconnect",
  async () => {
    const fixture = await startAgentPersonFixture();
    const {
      site,
      host,
      authority,
      witnessed,
      browser,
      profile,
      endpoint,
      transcript,
      connection,
      connectAgent,
      refusedOrDisconnected,
      owner,
      close,
    } = fixture;
    try {
      const agent = await connection.create({
        userId: host.ownerId,
        label: "Research assistant",
        clientName: "Research assistant",
        resource: endpoint.href,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        accessMode: "full-access",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: profile.id }],
        },
      });
      const token = connectionCredentialPrefix + randomBytes(32).toString("base64url");
      expect(await connection.connect(agent.id, { accessHash: credentialHash(token) })).toBe(true);
      const call = await connectAgent(token, true);
      const opened = await call("browser_use", {
        profileId: profile.id,
        code: `const page = await newPage(${JSON.stringify(site.origin)}); await page.waitForLoad(); print(page.tabId);`,
        operationKey: "open-form",
      });
      expect(
        opened.isError,
        JSON.stringify({
          content: opened.content,
          errors: browser.protocolErrors(),
          attached: browser.connectionCount(),
          stream: browser.streamOpen(),
        }),
      ).not.toBe(true);
      // Direct work belongs to the agent, in no task.
      expect(opened.structuredContent).not.toHaveProperty("taskId");
      const tabId = tabOutput.parse(opened.content)[0].text;
      const pending = (kind: Request["kind"], invoke: () => ReturnType<typeof call>) =>
        fixture.pending(kind, invoke, agent.id);

      const question = await pending("person.question", () =>
        call("ask_person", {
          operationKey: "ask",
          title: "Check the phone",
          detail: "Enter the code in the tab.",
          questions: [
            {
              question: "Did you enter it?",
              options: [{ label: "Done" }, { label: "Unable to do it" }],
            },
          ],
        }),
      );
      expect(question.row.agentOperation).toBeNull();
      expect(question.row.presentation).toMatchObject({
        title: "Connected agent Research assistant asks",
        detail: expect.stringContaining("> Enter the code in the tab."),
        fields: [expect.objectContaining({ custom: false, secret: false })],
      });
      const needs = await testRpcData(host.origin, "requests.list", {}, owner);
      expect(needs.requests).toContainEqual(
        expect.objectContaining({
          request: expect.objectContaining({
            id: question.requestId,
            originatingThreadId: null,
            originatingConnectionId: agent.id,
          }),
        }),
      );
      expect(await new NotificationStore(host.store.database).decide(question.reaction)).toEqual([
        expect.objectContaining({
          userId: host.ownerId,
          view: expect.objectContaining({
            threadId: null,
            title: "Research assistant",
            requestId: question.requestId,
            body: expect.stringContaining("Connected agent Research assistant"),
          }),
        }),
      ]);
      const answer = {
        type: "request.respond" as const,
        requestId: question.requestId,
        expectedRevision: question.expectedRevision,
      };
      await expect(
        testRpcData(
          host.origin,
          "commands.dispatch",
          {
            ...answer,
            idempotencyKey: "invalid-answer",
            response: { kind: "form", answers: { question_1: ["123456"] } },
          },
          owner,
        ),
      ).rejects.toThrow();
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          ...answer,
          idempotencyKey: "answer",
          response: { kind: "form", answers: { question_1: ["Done"] } },
        },
        owner,
      );
      expect((await question.result).structuredContent).toMatchObject({
        status: "completed",
        answer: "Done",
      });

      for (const [key, options] of [
        ["typed", {}],
        ["alternative", { options: [{ label: "Today" }, { label: "Tomorrow" }], custom: true }],
      ] as const) {
        const free = await pending("person.question", () =>
          call("ask_person", {
            operationKey: key,
            title: "Pick a delivery day",
            questions: [{ question: "When should it arrive?", ...options }],
          }),
        );
        expect(free.row.presentation).toMatchObject({
          fields: [expect.objectContaining({ custom: true, multiSelect: false, secret: false })],
        });
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "request.respond",
            requestId: free.requestId,
            expectedRevision: free.expectedRevision,
            idempotencyKey: key,
            response: { kind: "form", answers: { question_1: ["Next Friday"] } },
          },
          owner,
        );
        expect((await free.result).structuredContent).toMatchObject({
          status: "completed",
          answer: "Next Friday",
        });
      }

      const script = (operationKey: string, code: string) =>
        call("browser_use", {
          tabId,
          operationKey,
          code,
        });
      const pageBinding = `const page = await openPage(${JSON.stringify(tabId)});`;
      const form = await script(
        "detect-form",
        pageBinding + 'print(await page.locator("h1").innerText());',
      );
      expect(form.isError, JSON.stringify(form.content)).not.toBe(true);
      expect(form.content).toContainEqual({ type: "text", text: "Sign in" });

      const login = await pending("browser.password-sign-in", () =>
        call("saved_login_request", {
          tabId,
          site: site.origin,
          reason: "Continue in the browser",
          operationKey: "login",
        }),
      );
      const chooser = await testRpcData(
        host.origin,
        "browser.password-sign-in.get",
        { requestId: login.requestId },
        owner,
      );
      if (chooser.stage !== "approval") throw new Error("Expected a Passwords picker");
      const choice = chooser.accounts[0]!;
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "browser.password-sign-in.respond",
          requestId: login.requestId,
          expectedRevision: login.expectedRevision,
          idempotencyKey: "login-approve",
          decision: {
            kind: "approve",
            loginId: choice.id,
            revision: choice.revision,
            permissionVersion: 6,
            remember: true,
          },
        },
        owner,
      );
      const ready = z
        .object({
          status: z.literal("completed"),
          operationId: AgentOperationIdSchema,
          loginStatus: z.literal("ready"),
          loginRef: z.string(),
        })
        .parse((await login.result).structuredContent);
      const authorizationCommands = authority.commands.length;
      expect(
        (
          await call("saved_login_request", {
            tabId,
            site: site.origin,
            reason: "Continue in the browser",
            operationId: ready.operationId,
          })
        ).structuredContent,
      ).toMatchObject(ready);
      expect(authority.commands).toHaveLength(authorizationCommands);
      expect(authority.commands).toContainEqual(
        expect.objectContaining({ type: "login.authorize", alwaysAsk: true }),
      );
      expect(authority.commands).toContainEqual(
        expect.objectContaining({ type: "login.approve", remember: false }),
      );
      const fill = await script(
        "fill-login",
        pageBinding +
          `
        const reference = ${JSON.stringify(ready.loginRef)};
        const fill = async (field) => {
          await page.js(\`document.querySelector('[name=\${field}]').focus()\`);
          const result = await page.cdp("Opensteer.fillLogin", { loginRef: reference, field });
          if (result.status !== "filled") throw new Error(JSON.stringify(result));
        };
        await fill("username");
        await fill("password");
        await page.getByRole("button", { name: "Sign in" }).click();
        const signedIn = page.getByRole("heading", { name: "Signed in" });
        await signedIn.waitFor();
        print(await signedIn.innerText());
      `,
      );
      expect(fill.isError, JSON.stringify(fill.content)).not.toBe(true);
      expect(fill.content).toContainEqual({ type: "text", text: "Signed in" });

      const card = await pending("browser.password-sign-in", () =>
        call("card_request", {
          tabId,
          site: site.origin,
          reason: "Prepare a checkout",
          operationKey: "card",
        }),
      );
      const cardChooser = await testRpcData(
        host.origin,
        "browser.password-sign-in.get",
        { requestId: card.requestId },
        owner,
      );
      if (cardChooser.stage !== "card-approval") throw new Error("Expected a card picker");
      const cardChoice = cardChooser.cards[0]!;
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "browser.password-sign-in.respond",
          requestId: card.requestId,
          expectedRevision: card.expectedRevision,
          idempotencyKey: "card-allow",
          decision: {
            kind: "approve-card",
            cardId: cardChoice.id,
            revision: cardChoice.revision,
            permissionVersion: 7,
          },
        },
        owner,
      );
      const cardReply = (await card.result).structuredContent;
      expect(cardReply).not.toHaveProperty("lastFour");
      expect(cardReply).not.toHaveProperty("brand");
      expect(cardReply).toMatchObject({
        status: "completed",
        cardStatus: "ready",
        cardRef: expect.stringMatching(/^crd_/u),
      });
      expect(witnessed).toEqual([true, true]);

      const cardRef = z.object({ cardRef: z.string() }).parse(cardReply).cardRef;
      const checkReferences = (page: string) => `
        print((await ${page}.cdp("Opensteer.fillLogin", ${JSON.stringify({
          loginRef: ready.loginRef,
          field: "password",
        })})).status);
        print((await ${page}.cdp("Opensteer.fillCard", ${JSON.stringify({
          cardRef,
          field: "number",
        })})).status);
      `;
      const fillCommandCount = () =>
        browser
          .receivedCommands()
          .filter(
            (entry) =>
              z
                .object({ method: z.enum(["Opensteer.fillLogin", "Opensteer.fillCard"]) })
                .safeParse(entry.command).success,
          ).length;
      const beforeReplay = fillCommandCount();
      const expectExpired = (result: Awaited<ReturnType<typeof call>>) => {
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        const receipt = z
          .object({
            status: z.literal("completed"),
            operationId: AgentOperationIdSchema,
          })
          .parse(result.structuredContent);
        expect(result.content).toEqual([
          { type: "text", text: "expired" },
          { type: "text", text: "expired" },
          { type: "text", text: `Receipt: ${JSON.stringify(receipt)}` },
        ]);
      };
      expectExpired(
        await script(
          "other-tab",
          `
        const otherPage = await newPage(${JSON.stringify(site.origin)});
        ${checkReferences("otherPage")}
      `,
        ),
      );
      const sibling = await connection.create({
        userId: host.ownerId,
        label: "Another research assistant",
        clientName: "Another research assistant",
        resource: endpoint.href,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        accessMode: "full-access",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: profile.id }],
        },
      });
      const siblingToken = connectionCredentialPrefix + randomBytes(32).toString("base64url");
      expect(
        await connection.connect(sibling.id, { accessHash: credentialHash(siblingToken) }),
      ).toBe(true);
      const siblingCall = await connectAgent(siblingToken);
      expectExpired(
        await siblingCall("browser_use", {
          profileId: profile.id,
          code: `
          const ownPage = await newPage(${JSON.stringify(site.origin)});
          ${checkReferences("ownPage")}
        `,
        }),
      );
      for (const tool of ["saved_login_request", "card_request"]) {
        const ask = (target: string) =>
          siblingCall(tool, {
            tabId: target,
            site: site.origin,
            reason: "Sign in",
          });
        const hidden = await ask(tabId);
        const missing = await ask(createId("tab"));
        expect(hidden.isError).toBe(true);
        expect(hidden.content).toEqual(missing.content);
      }
      const otherSite = site.origin.replace("passwords-fixture.test", "other-fixture.test");
      expectExpired(
        await script(
          "other-site",
          pageBinding +
            `
        await page.goto(${JSON.stringify(otherSite)});
        ${checkReferences("page")}
      `,
        ),
      );
      expect(fillCommandCount()).toBe(beforeReplay);
      const returned = await script(
        "return-to-form",
        pageBinding +
          `
        await page.goto(${JSON.stringify(site.origin)});
      `,
      );
      expect(returned.isError, JSON.stringify(returned.content)).not.toBe(true);

      const stillWaiting = await pending("person.question", () =>
        call("ask_person", {
          operationKey: "still-waiting",
          title: "Check the approval",
          questions: [{ question: "Did it go through?" }],
        }),
      );
      await expect(
        testRpcData(
          host.origin,
          "commands.dispatch",
          {
            ...answer,
            idempotencyKey: "old-answer",
            response: { kind: "form", answers: { question_1: ["Done"] } },
          },
          owner,
        ),
      ).rejects.toThrow();
      expect((await host.store.requests.get(stillWaiting.requestId))?.status).toBe("pending");

      const waitingLogin = await pending("browser.password-sign-in", () =>
        call("saved_login_request", {
          tabId,
          site: site.origin,
          reason: "Sign in again",
          operationKey: "cancel-login",
        }),
      );
      const pendingPicker = await testRpcData(
        host.origin,
        "browser.password-sign-in.get",
        { requestId: waitingLogin.requestId },
        owner,
      );
      expect(pendingPicker.stage).toBe("approval");
      expect(witnessed).toEqual([true, true, true]);
      const tab = await host.store.database
        .selectFrom("personalTabs")
        .select("pageBinding")
        .where("id", "=", tabId)
        .executeTakeFirstOrThrow();
      if (!tab.pageBinding) throw new Error("Missing Browser Session");
      const staleRef = {
        method: "Opensteer.fillLogin",
        parameters: { loginRef: ready.loginRef, field: "password" },
      };
      const staleCard = {
        method: "Opensteer.fillCard",
        parameters: { cardRef, field: "number" },
      };
      const { generation } = await host.store.database
        .selectFrom("agentWork")
        .select("generation")
        .where("connectionId", "=", agent.id)
        .executeTakeFirstOrThrow();
      const bind = {
        ownerId: host.ownerId,
        agentBindingId: agentWorkBinding(agent.id, generation),
        sessionId: tab.pageBinding.sessionId,
        scriptTabId: tabId,
        scriptOwner: { kind: "agent" as const, connectionId: agent.id },
      };
      const attachment = await host.runtime.browser.attachCdpForAgent(bind, () => undefined);
      close.push(async () => attachment.close());
      const lastFill = browser
        .receivedCommands()
        .findLast(
          (entry) =>
            z.object({ method: z.literal("Opensteer.fillLogin") }).safeParse(entry.command).success,
        );
      const {
        command: { sessionId },
      } = z.object({ command: z.object({ sessionId: z.string() }) }).parse(lastFill);
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "connection.revoke",
          connectionId: agent.id,
          idempotencyKey: "disconnect",
        },
        owner,
      );
      expect(await refusedOrDisconnected(stillWaiting.result)).toBe(true);
      expect((await host.store.requests.get(stillWaiting.requestId))?.status).toBe("cancelled");
      expect((await host.store.requests.get(waitingLogin.requestId))?.status).toBe("cancelled");
      // The call waiting for the person is answered on its own request, never cut, and with an
      // ending only: whichever comes first, the wait's own wake or the stop, the agent's
      // authority has ended, so no result is written, and nothing of a sign-in.
      const ended = await waitingLogin.result;
      // Its receipt alone, in either order: completed (its result withheld) when its own wake came
      // first, unknown or refused when the stop did, the changed access alone when neither was
      // written in time; never a result, and nothing of a sign-in.
      const receipt = ended.structuredContent as { status?: string; error?: { code: string } };
      expect(
        ["completed", "unknown", "refused", "access_changed"],
        JSON.stringify(ended),
      ).toContain(receipt.status ?? receipt.error?.code);
      expect(JSON.stringify(ended)).not.toMatch(/loginRef|loginStatus|summary|password/iu);
      const approvals = authority.commands.filter(({ type }) => type === "login.approve").length;
      expect(
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "browser.password-sign-in.respond",
            requestId: waitingLogin.requestId,
            expectedRevision: waitingLogin.expectedRevision,
            idempotencyKey: "late-login",
            decision: {
              kind: "approve",
              loginId: choice.id,
              revision: choice.revision,
              remember: false,
              permissionVersion: 6,
            },
          },
          owner,
        ),
      ).toMatchObject({ status: "cancelled" });
      expect(authority.commands.filter(({ type }) => type === "login.approve")).toHaveLength(
        approvals,
      );
      const forwardedBefore = browser.receivedCommands().length;
      for (const command of [staleRef, staleCard])
        expect(
          await attachment.request({ ...command, sessionId }).catch(() => ({ status: "expired" })),
        ).toEqual({ status: "expired" });
      expect(
        browser
          .receivedCommands()
          .slice(forwardedBefore)
          .filter(
            (entry) =>
              z
                .object({ method: z.enum(["Opensteer.fillLogin", "Opensteer.fillCard"]) })
                .safeParse(entry.command).success,
          ),
      ).toHaveLength(0);

      const traffic = JSON.stringify(transcript);
      for (const value of [
        passwordFixture.username,
        passwordFixture.password,
        passwordFixture.code,
      ])
        expect(traffic).not.toContain(value);
    } finally {
      await fixture.dispose();
    }
  },
  // A whole person-and-Passwords journey through a real browser: 25s alone, more on a loaded shard.
  120_000,
);

it
  .skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)
  .each(["saved_login_request", "card_request"] as const)(
  "%s asks the person whether or not the Mac has something saved, and tells the agent the same either way",
  async (tool) => {
    // Long enough for the Request to open, short enough that the agent's first answer is the
    // pending one it would see.
    const fixture = await startAgentPersonFixture({ agentOperationHoldMs: 5_000 });
    const { site, host, authority, profile, endpoint, connection, connectAgent, owner } = fixture;
    try {
      const agent = await connection.create({
        userId: host.ownerId,
        label: "Research assistant",
        clientName: "Research assistant",
        resource: endpoint.href,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        accessMode: "full-access",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: profile.id }],
        },
      });
      const token = connectionCredentialPrefix + randomBytes(32).toString("base64url");
      expect(await connection.connect(agent.id, { accessHash: credentialHash(token) })).toBe(true);
      const call = await connectAgent(token);
      const opened = await call("browser_use", {
        profileId: profile.id,
        code: `const page = await newPage(${JSON.stringify(site.origin)}); await page.waitForLoad(); print(page.tabId);`,
        operationKey: "open-form",
      });
      expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
      const tabId = tabOutput.parse(opened.content)[0].text;

      /** What the agent sees while the person decides, and once they say Not now. */
      const declined = async (saved: boolean) => {
        authority.policy.saved = saved;
        const input = { tabId, site: site.origin, reason: "Continue in the browser" };
        const shown = await fixture.pending(
          "browser.password-sign-in",
          () => call(tool, { ...input, operationKey: `${tool}-${saved}` }),
          agent.id,
        );
        const waiting = await shown.result;
        const { operationId } = z
          .object({ status: z.literal("pending"), operationId: AgentOperationIdSchema })
          .parse(waiting.structuredContent);
        const card = await testRpcData(
          host.origin,
          "browser.password-sign-in.get",
          { requestId: shown.requestId },
          owner,
        );
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "browser.password-sign-in.respond",
            requestId: shown.requestId,
            expectedRevision: shown.expectedRevision,
            idempotencyKey: `${tool}-${saved}-decline`,
            decision: { kind: "decline" },
          },
          owner,
        );
        const stillPending = (reply: Awaited<ReturnType<typeof call>>) =>
          z.object({ status: z.literal("pending") }).safeParse(reply.structuredContent).success;
        let answered = await call(tool, { ...input, operationId });
        for (let wait = 0; stillPending(answered) && wait < 20; wait++)
          answered = await call(tool, { ...input, operationId });
        const row = await host.store.database
          .selectFrom("agentOperations")
          .select(["state", "decision", "ending", "resultSummary"])
          .where("id", "=", operationId)
          .executeTakeFirstOrThrow();
        // Only what names this one call differs between two calls: its ids.
        const seen = JSON.stringify({ waiting, answered, row })
          .replaceAll(operationId, "<operation>")
          .replaceAll(shown.requestId, "<request>");
        return { card, seen };
      };

      const something = await declined(true);
      const nothing = await declined(false);
      // The agent cannot tell them apart: the same bytes, a real Request in both.
      expect(nothing.seen).toBe(something.seen);
      expect(something.seen).toContain('"requestId":"<request>"');
      // A decline, exactly as for a saved one: never interrupted or unavailable.
      expect(something.seen).toContain(
        tool === "card_request" ? '"cardStatus":"declined"' : '"loginStatus":"declined"',
      );
      expect(something.seen).not.toContain("interrupted");
      // The person sees the truth.
      expect(something.card).toMatchObject(
        tool === "card_request"
          ? { stage: "card-approval", cards: [expect.anything()] }
          : { stage: "approval", accounts: [expect.anything()] },
      );
      expect(nothing.card).toMatchObject(
        tool === "card_request"
          ? { stage: "card-approval", cards: [] }
          : { stage: "approval", accounts: [] },
      );
    } finally {
      await fixture.dispose();
    }
  },
  240_000,
);

/** The agent fixture with what the reviewed-action tests share: agents of either access, and the person's yes. */
async function startReviewFixture() {
  const fixture = await startAgentPersonFixture();
  const { host, profile, endpoint, connection, connectAgent, owner, transcript } = fixture;
  const newAgent = async (
    label: string,
    accessMode: "approval-required" | "full-access",
    grant: AgentGrant,
  ) => {
    const entry = await connection.create({
      userId: host.ownerId,
      label,
      clientName: label,
      resource: endpoint.href,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      accessMode,
      grant,
    });
    const bearer = connectionCredentialPrefix + randomBytes(32).toString("base64url");
    expect(await connection.connect(entry.id, { accessHash: credentialHash(bearer) })).toBe(true);
    return { entry, call: await connectAgent(bearer, true) };
  };
  return {
    ...fixture,
    workGrant: {
      scope: "selected" as const,
      tasks: false,
      resources: [{ kind: "browser-profile" as const, profileId: profile.id }],
    },
    newAgent,
    /** An agent that asks first, lent a browser profile the work agent does not have. */
    newPrivateAgent: async (label: string) => {
      const other = await host.store.createBrowserProfile({
        ownerId: host.ownerId,
        homeRunnerId: fixture.browser.runnerId,
        idempotencyKey: "private",
        name: "Private",
      });
      return newAgent(label, "approval-required", {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "browser-profile", profileId: other.id }],
      });
    },
    allowOnce: (
      request: { requestId: Request["id"]; expectedRevision: string },
      idempotencyKey: string,
    ) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.respond",
          requestId: request.requestId,
          expectedRevision: request.expectedRevision,
          idempotencyKey,
          response: { kind: "form", answers: { decision: ["allow"] } },
        },
        owner,
      ),
    expectNoSecrets: () => {
      const traffic = JSON.stringify(transcript);
      for (const value of [
        passwordFixture.username,
        passwordFixture.password,
        passwordFixture.code,
      ])
        expect(traffic).not.toContain(value);
    },
  };
}

describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "an agent whose actions are reviewed",
  () => {
    let fixture: Awaited<ReturnType<typeof startReviewFixture>>;
    // Starting the Home and its browser takes most of the time on a slow machine: it is the setup,
    // which has a limit of its own.
    beforeEach(async ({ onTestFinished }) => {
      fixture = await startReviewFixture();
      onTestFinished(() => fixture.dispose());
    });

    it("shows the person the whole script before an approval-required agent opens a tab, and tells other agents nothing of that tab", async () => {
      const {
        site,
        authority,
        browser,
        profile,
        pending,
        workGrant,
        newAgent,
        newPrivateAgent,
        allowOnce,
        expectNoSecrets,
      } = fixture;
      const { entry: supervised, call: reviewedCall } = await newAgent(
        "Approval fixture",
        "approval-required",
        workGrant,
      );
      const openScript = `const page = await newPage(${JSON.stringify(site.origin)}); await page.waitForLoad(); print(page.tabId);\n/* `;
      const reviewedOpen = {
        profileId: profile.id,
        code: openScript.padEnd(requestOperationCallsMaxLength - 2, "x") + "*/",
        operationKey: "reviewed-open",
      };
      const beforeOpen = browser.receivedCommands().length;
      const queuedOpen = await pending(
        "person.question",
        () => reviewedCall("browser_use", reviewedOpen),
        supervised.id,
      );
      expect(browser.receivedCommands()).toHaveLength(beforeOpen);
      expect(reviewedOpen.code).toHaveLength(requestOperationCallsMaxLength);
      const presentation = queuedOpen.row.presentation;
      if (presentation.kind !== "form" || !presentation.detail)
        throw new Error("The Request must have plain detail");
      expect(presentation.detail.length).toBeLessThanOrEqual(requestTextMaxLength);
      expect(presentation.detail.endsWith(requestOperationCallsHeading + reviewedOpen.code)).toBe(
        true,
      );
      expect(queuedOpen.row.agentOperation?.calls).toBe(reviewedOpen.code);
      await allowOnce(queuedOpen, "allow-reviewed-open");
      const realOpen = await queuedOpen.result;
      expect(realOpen.structuredContent).toMatchObject({ status: "completed" });
      const reviewedTabId = tabOutput.parse(realOpen.content)[0].text;

      const restricted = await newPrivateAgent("Other agent");
      const authorityCalls = authority.commands.length;
      const requestLogin = (target: string, operationKey: string) =>
        restricted.call("saved_login_request", {
          tabId: target,
          site: site.origin,
          reason: "Continue",
          operationKey,
        });
      const unshared = await requestLogin(reviewedTabId, "unshared");
      const missing = await requestLogin("does-not-exist", "missing");
      expect(unshared.isError).toBe(true);
      expect(unshared.content).toEqual(missing.content);
      expect(authority.commands).toHaveLength(authorityCalls);
      expectNoSecrets();
    });

    it("closes only the tab the person approved, never the one reopened in its place", async () => {
      const {
        site,
        host,
        browser,
        profile,
        pending,
        workGrant,
        newAgent,
        allowOnce,
        expectNoSecrets,
      } = fixture;
      const { entry: supervised, call: reviewedCall } = await newAgent(
        "Approval fixture",
        "approval-required",
        workGrant,
      );
      const queuedOpen = await pending(
        "person.question",
        () =>
          reviewedCall("browser_use", {
            profileId: profile.id,
            code: `const page = await newPage(${JSON.stringify(site.origin)}); await page.waitForLoad(); print(page.tabId);`,
            operationKey: "reviewed-open",
          }),
        supervised.id,
      );
      await allowOnce(queuedOpen, "allow-reviewed-open");
      const reviewedTabId = tabOutput.parse((await queuedOpen.result).content)[0].text;

      const reviewedClose = (operationKey: string) =>
        pending(
          "person.question",
          () =>
            reviewedCall("browser_use", {
              tabId: reviewedTabId,
              operationKey,
              code: `const page = await openPage(${JSON.stringify(reviewedTabId)}); await page.close();`,
            }),
          supervised.id,
        );
      const queuedClose = await reviewedClose("reviewed-close");
      const closeOperation = AgentOperationIdSchema.parse(
        queuedClose.row.agentOperation?.operationId,
      );
      const admittedClose = await host.store.database
        .selectFrom("agentOperations")
        .select("targetGeneration")
        .where("id", "=", closeOperation)
        .executeTakeFirstOrThrow();
      const oldTab = await host.store.database
        .selectFrom("personalTabs")
        .select("generation")
        .where("id", "=", reviewedTabId)
        .executeTakeFirstOrThrow();
      expect(admittedClose.targetGeneration).toBe(String(oldTab.generation));
      const ownerActor = { kind: "person" as const, ownerId: host.ownerId };
      const connectionTab = host.runtime.tabs.connectionTab.bind(host.runtime.tabs);
      const race = vi
        .spyOn(host.runtime.tabs, "connectionTab")
        .mockImplementationOnce(async (...args) => {
          expect(
            (await host.runtime.tabs.close(ownerActor, [reviewedTabId], "person-close")).closed,
          ).toEqual([reviewedTabId]);
          await host.runtime.tabs.reopen(ownerActor, reviewedTabId, "person-reopen");
          return connectionTab(...args);
        });
      await allowOnce(queuedClose, "allow-reviewed-close");
      const closeResult = await queuedClose.result.finally(() => race.mockRestore());
      expect(closeResult.structuredContent).not.toMatchObject({ status: "completed" });
      const settledClose = await host.store.database
        .selectFrom("agentOperations")
        .select("state")
        .where("id", "=", closeOperation)
        .executeTakeFirstOrThrow();
      expect(settledClose.state).toBe("failed");
      const replacement = await host.store.database
        .selectFrom("personalTabs")
        .select(["closedAt", "generation"])
        .where("id", "=", reviewedTabId)
        .executeTakeFirstOrThrow();
      expect(replacement.closedAt).toBeNull();
      expect(replacement.generation).not.toBe(oldTab.generation);
      const beforeFreshClose = browser.receivedCommands().length;
      const freshClose = await reviewedClose("reviewed-close-new-generation");
      await allowOnce(freshClose, "allow-close-new-generation");
      const closed = await freshClose.result;
      expect(closed.structuredContent).toMatchObject({ status: "completed" });
      expect(closed.isError).not.toBe(true);
      expect(browser.receivedCommands().slice(beforeFreshClose)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            command: expect.objectContaining({ method: "Target.closeTarget" }),
          }),
        ]),
      );
      expectNoSecrets();
    });

    it("cancels an agent's open question when the person stops it, narrows it or its access expires", async () => {
      const {
        host,
        connection,
        refusedOrDisconnected,
        owner,
        pending,
        newPrivateAgent,
        expectNoSecrets,
      } = fixture;
      for (const action of ["stop", "narrow", "expire"] as const) {
        const agent = await newPrivateAgent(action);
        const open = await pending(
          "person.question",
          () =>
            agent.call("ask_person", {
              title: "Finish sign-in",
              questions: [{ question: "Did you finish?" }],
              operationKey: "ask",
            }),
          agent.entry.id,
        );
        if (action === "stop") {
          expect(
            await testRpcData(
              host.origin,
              "commands.dispatch",
              { type: "agent.stop", connectionId: agent.entry.id, idempotencyKey: action },
              owner,
            ),
          ).toMatchObject({ stopped: true });
        } else if (action === "narrow") {
          const current = (await connection.list(host.ownerId)).find(
            ({ id }) => id === agent.entry.id,
          );
          if (current?.grantRevision === undefined)
            throw new Error("The connection has no grant revision.");
          await testRpcData(
            host.origin,
            "commands.dispatch",
            {
              type: "connection.update",
              connectionId: agent.entry.id,
              expectedRevision: current.grantRevision,
              grant: { scope: "selected", tasks: true, resources: [] },
              idempotencyKey: action,
            },
            owner,
          );
        } else {
          await host.store.database
            .updateTable("agentConnections")
            .set({ expiresAt: new Date(1) })
            .where("id", "=", agent.entry.id)
            .execute();
          const result = await host.store.driveConnectionCleanups();
          expect(result.failures).toEqual([]);
        }
        expect(
          action === "stop"
            ? (await open.result).isError
            : await refusedOrDisconnected(open.result),
          action,
        ).toBe(true);
        expect((await host.store.requests.get(open.requestId))?.status).toBe("cancelled");
        await expect(
          testRpcData(
            host.origin,
            "commands.dispatch",
            {
              type: "request.respond",
              requestId: open.requestId,
              expectedRevision: open.expectedRevision,
              idempotencyKey: "late-" + action,
              response: { kind: "form", answers: { question_1: ["Done"] } },
            },
            owner,
          ),
        ).rejects.toThrow();
      }
      expectNoSecrets();
    });

    it("says a command ran when its answer cannot be carried, and that an open whose reply was lost is unknown", async () => {
      const { site, host, profile, workGrant, newAgent, setLoseOpenReply, expectNoSecrets } =
        fixture;
      const { call: lostCall } = await newAgent("Lost reply fixture", "full-access", workGrant);

      // A7: a command the page ran, whose answer arrived but cannot be carried (deeper than an
      // answer may be): nothing is unknown, so the agent is told the command ran and its answer
      // was dropped, as a failure of that call, and the row says failed; it happened.
      const ranUrl = `${site.origin}/?reply-limit`;
      const tooDeep = await lostCall("browser_use", {
        profileId: profile.id,
        code: `const page = await newPage(${JSON.stringify(ranUrl)});
        await page.cdp("Runtime.evaluate", {
          expression: "document.title = 'ran'; let o = {}; for (let i = 0; i < 40; i++) o = { o }; o",
          returnByValue: true,
        });`,
        operationKey: "reply-limit-after-effect",
      });
      const uncertain = z
        .object({ operationId: AgentOperationIdSchema })
        .passthrough()
        .parse(tooDeep.structuredContent);
      expect(uncertain).toMatchObject({ status: "failed", operationId: expect.any(String) });
      expect(JSON.stringify(tooDeep)).toContain(
        "The command ran, but its answer is too deeply nested or has too many entries",
      );
      const uncertainRow = await host.store.database
        .selectFrom("agentOperations")
        .select(["state", "outcome", "contactLostAt"])
        .where("id", "=", AgentOperationIdSchema.parse(uncertain.operationId))
        .executeTakeFirstOrThrow();
      expect(uncertainRow).toEqual({ state: "failed", outcome: "failed", contactLostAt: null });
      const seen = await lostCall("browser_use", {
        profileId: profile.id,
        code: `const tab = (await pages()).find((entry) => entry.url === ${JSON.stringify(ranUrl)});
        return tab ? await (await openPage(tab.tabId)).title() : null;`,
        operationKey: "reply-limit-effect-seen",
      });
      expect(JSON.stringify(seen.content)).toContain("ran");

      const loseOpenReply = { url: `${site.origin}/?drop-open-reply`, observed: false };
      setLoseOpenReply(loseOpenReply);
      const lost = await lostCall("browser_use", {
        profileId: profile.id,
        code: `await newPage(${JSON.stringify(loseOpenReply.url)});`,
        operationKey: "lost-browser-open-reply",
      });
      const unknown = z
        .object({ operationId: AgentOperationIdSchema })
        .passthrough()
        .parse(lost.structuredContent);
      expect(loseOpenReply.observed).toBe(true);
      expect(unknown).toMatchObject({ status: "unknown", operationId: expect.any(String) });
      expect(unknown).not.toHaveProperty("taskId");
      const lostRow = await host.store.database
        .selectFrom("agentOperations")
        .select("state")
        .where("id", "=", AgentOperationIdSchema.parse(unknown.operationId))
        .executeTakeFirstOrThrow();
      expect(lostRow.state).toBe("unknown");
      expectNoSecrets();
    });
  },
);

async function signInFixture() {
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      if (request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = new URLSearchParams(Buffer.concat(chunks).toString());
        const valid =
          body.get("username") === passwordFixture.username &&
          body.get("password") === passwordFixture.password;
        response.end(valid ? "<h1>Signed in</h1>" : "<h1>Wrong login</h1>");
        return;
      }
      response.end(`<h1>Sign in</h1><form method="post">
        <label>Email <input name="username" type="email"></label>
        <label>Password <input name="password" type="password"></label>
        <button>Sign in</button></form>`);
    })().catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://passwords-fixture.test:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "ends a connected agent's call off the pool when its grant changes in the middle of it: nothing more reaches the page",
  async () => {
    const fixture = await startAgentPersonFixture();
    let narrow: (() => Promise<void>) | undefined;
    // The page the script opens asks for this address: the person narrows the connection
    // before it is answered, while the script's call is still running.
    const narrowing = createServer((_request, response) => {
      const change = narrow;
      narrow = undefined;
      void (change ? change() : Promise.resolve()).then(() => {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><title>Narrowed</title>");
      });
    });
    narrowing.listen(0, "127.0.0.1");
    await once(narrowing, "listening");
    const address = `http://127.0.0.1:${(narrowing.address() as AddressInfo).port}/narrow`;
    try {
      const { host, profile, endpoint, connection, connectAgent } = fixture;
      const agent = await connection.create({
        userId: host.ownerId,
        label: "Research assistant",
        clientName: "Research assistant",
        resource: endpoint.href,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        accessMode: "full-access",
        grant: { scope: "everything" },
      });
      const token = connectionCredentialPrefix + randomBytes(32).toString("base64url");
      expect(await connection.connect(agent.id, { accessHash: credentialHash(token) })).toBe(true);
      const call = await connectAgent(token);
      narrow = async () => {
        const { grantRevision } = await host.store.database
          .selectFrom("agentConnections")
          .select("grantRevision")
          .where("id", "=", agent.id)
          .executeTakeFirstOrThrow();
        await connection.update(host.ownerId, {
          connectionId: agent.id,
          expectedRevision: grantRevision,
          grant: {
            scope: "selected",
            tasks: false,
            resources: [{ kind: "browser-profile", profileId: profile.id }],
          },
        });
      };
      const result = await call("browser_use", {
        profileId: profile.id,
        code: `const page = await newPage(${JSON.stringify(address)}); await page.waitForLoad(); await page.evaluate(() => { document.title = "after-narrowing"; }); return "ran";`,
        operationKey: "mid-call",
      });
      expect(narrow).toBeUndefined();
      // The call ends at its next command: what it had done (the page it opened) may have taken
      // effect, so it ends unknown (rule 4), and nothing more is sent.
      expect(JSON.stringify(result.content)).toContain(String.raw`\"status\":\"unknown\"`);
      expect(JSON.stringify(result.content)).not.toContain('"ran"');
      const page = fixture.chromiumPages().find((open) => open.url() === address);
      if (!page) throw new Error("The script's page is not open.");
      const title = await (
        await page.cdp()
      ).send<{ result: { value: string } }>("Runtime.evaluate", {
        expression: "document.title",
        returnByValue: true,
      });
      expect(title.result.value).not.toBe("after-narrowing");
    } finally {
      narrowing.close();
      await fixture.dispose();
    }
  },
);

it("ends the page of a tab the person closes on the Home's own browser runtime, with its session's last page the session, and loads the address again on reopen", async () => {
  const fixture = await startAgentPersonFixture();
  try {
    const { host, profile, site } = fixture;
    const actor = { kind: "person" as const, ownerId: host.ownerId };
    const opened = await host.runtime.tabs.open(
      actor,
      { kind: "page", url: `${site.origin}/?person-close`, profileId: profile.id },
      "person-open",
    );
    const tabId = opened.tab.tabId;
    const page = await vi.waitFor(
      () => {
        const found = fixture
          .chromiumPages()
          .find((candidate) => candidate.url().includes("person-close"));
        if (!found) throw new Error("The person's tab has no page in Chromium yet.");
        return found;
      },
      { timeout: 15_000 },
    );
    // The session the page runs in: the close lets go of it in its own commit.
    const { pageBinding } = await host.store.database
      .selectFrom("personalTabs")
      .select("pageBinding")
      .where("id", "=", tabId)
      .executeTakeFirstOrThrow();
    const sessionId = (pageBinding as { sessionId: string } | null)?.sessionId;
    if (!sessionId) throw new Error("The open tab names no session.");
    expect((await host.runtime.tabs.close(actor, [tabId], "person-close")).closed).toEqual([tabId]);
    // On a Home's own runtime the close's first attempt is awaited before tabs.close returns
    // (browser-service's #queuePhysicalPageClose resolves after it): the page is gone by then.
    await vi.waitFor(() => expect(page.isClosed()).toBe(true), { timeout: 2_000 });
    // The closed tab let go of its page.
    expect(
      (
        await host.store.database
          .selectFrom("personalTabs")
          .select("pageBinding")
          .where("id", "=", tabId)
          .executeTakeFirstOrThrow()
      ).pageBinding,
    ).toBeNull();
    // It was the session's last page: as in a regular browser, nothing of it is left running.
    await vi.waitFor(
      async () =>
        expect(
          (
            await host.store.database
              .selectFrom("browserSessions")
              .select("state")
              .where("id", "=", sessionId as never)
              .executeTakeFirstOrThrow()
          ).state,
        ).toBe("closed"),
      { timeout: 2_000 },
    );
    expect(fixture.chromiumPages().filter((open) => !open.isClosed())).toEqual([]);
    // Reopened, the tab loads its address again, as the web app's reopen and activate do.
    await host.runtime.tabs.reopen(actor, tabId, "person-reopen");
    await host.runtime.tabs.activate(host.ownerId, tabId, "person-reactivate");
    await vi.waitFor(
      () =>
        expect(
          fixture
            .chromiumPages()
            .some((open) => !open.isClosed() && open.url().includes("person-close")),
        ).toBe(true),
      { timeout: 15_000 },
    );
  } finally {
    await fixture.dispose();
  }
});

it("never reuses a closed tab's page on the Home's own runtime: a reopen while the close is under way loads the address again in a page of its own", async () => {
  const fixture = await startAgentPersonFixture();
  const pages = fixture.host.runtime.browser.pageTabs;
  const closeViewers = pages.closeViewers;
  try {
    const { host, profile, site } = fixture;
    const actor = { kind: "person" as const, ownerId: host.ownerId };
    const opened = await host.runtime.tabs.open(
      actor,
      { kind: "page", url: `${site.origin}/?reopen-gap`, profileId: profile.id },
      "gap-open",
    );
    const tabId = opened.tab.tabId;
    const first = await vi.waitFor(
      () => {
        const found = fixture.chromiumPages().find((open) => open.url().includes("reopen-gap"));
        if (!found) throw new Error("The person's tab has no page in Chromium yet.");
        return found;
      },
      { timeout: 15_000 },
    );
    // The tab keeps the page's address: the reopen loads it again.
    await vi.waitFor(
      async () => {
        await host.runtime.browser.flushPendingTabDescriptors();
        const { url } = await host.store.database
          .selectFrom("personalTabs")
          .select("url")
          .where("id", "=", tabId)
          .executeTakeFirstOrThrow();
        expect(url).toContain("reopen-gap");
      },
      { timeout: 10_000 },
    );
    // The close has committed; its page step waits while the person reopens the tab.
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pages.closeViewers = async (...args) => {
      reached.resolve();
      await release.promise;
      return closeViewers.apply(pages, args);
    };
    const closing = host.runtime.tabs.close(actor, [tabId], "gap-close");
    await reached.promise;
    await host.runtime.tabs.reopen(actor, tabId, "gap-reopen");
    await host.runtime.tabs.activate(host.ownerId, tabId, "gap-activate");
    // A page of its own loads the address again; the closed tab's page is not reused.
    const second = await vi.waitFor(
      () => {
        const found = fixture
          .chromiumPages()
          .find((open) => open !== first && !open.isClosed() && open.url().includes("reopen-gap"));
        if (!found) throw new Error("The reopened tab has no page of its own.");
        return found;
      },
      { timeout: 15_000 },
    );
    release.resolve();
    expect((await closing).closed).toEqual([tabId]);
    await vi.waitFor(() => expect(first.isClosed()).toBe(true), { timeout: 5_000 });
    expect(second.isClosed()).toBe(false);
    const row = await host.store.database
      .selectFrom("personalTabs")
      .select(["closedAt"])
      .where("id", "=", tabId)
      .executeTakeFirstOrThrow();
    expect(row.closedAt).toBeNull();
  } finally {
    pages.closeViewers = closeViewers;
    await fixture.dispose();
  }
});
