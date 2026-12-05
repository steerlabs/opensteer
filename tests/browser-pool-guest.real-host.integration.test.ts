import { MediaHub } from "../apps/host/src/media/media-hub.js";
import { mediaRouter } from "../apps/host/src/media/media-service.js";
/**
 * The proof of pool-runtime-in-guest.md on a real pool host: one Home (the product's browser
 * service and pool coordinator, the agent client, and the Runner's browser relay and bridge, in
 * this process) drives one real guest running our runtime, through the agent and the relay.
 *
 * Runs only when OPENSTEER_POOL_REAL_HOST names the run's endpoints (see bench/RESULTS-3.md):
 * the agent, its administration interface and the relay, reached through an IAP SSH forward.
 */
import { execFileSync } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fastify from "fastify";
import { sql } from "kysely";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { readBrowserPoolSlot, TabStore } from "../packages/database/src/index.js";
import {
  MEDIA_FRAME_HEADER_BYTES,
  MediaCodec,
  MediaRecordType,
  encodeAckRecord,
  encodeControlRecord,
  peekMediaRecord,
  readFrameHeader,
} from "../packages/media/src/index.js";
import { rawDataBuffer } from "../packages/shared/src/webSocketFrame.js";
import {
  createStoreFixture,
  personalBrowserRepository,
} from "../packages/database/src/store.integration.test-support.js";
import { BrowserSessionIdSchema } from "../packages/protocol/src/browser.js";
import { RunnerAuxiliaryFrameFenceSchema } from "../packages/protocol/src/index.js";
import { createId } from "../packages/core/src/index.js";
import { callBrowserPoolAgentAdmin } from "../packages/browser-runtime-core/src/browser-pool-agent-wire.js";
import { LocalBrowserRuntimeBridge } from "../packages/runner-client/src/browser-bridge.js";
import { BrowserModuleRelay } from "../packages/runner-client/src/browser-relay.js";
import {
  openPoolRelay,
  PoolRelayRefused,
  requestOverTunnel,
} from "../packages/shared/src/poolRelay.js";
import { BrowserPoolCoordinator } from "../apps/host/src/browser/browser-pool-coordinator.js";
import {
  managedBrowserPool,
  managedBrowserPoolRegistration,
  RelayBrowserPoolRuntimeChannel,
} from "../apps/host/src/browser/managed-pool.js";
import { BrowserService } from "../apps/host/src/browser/browser-service.js";
import { BrowserLocalProfiles } from "../apps/host/src/browser/browser-local-profiles.js";
import { BrowserAttachTicketSigner } from "../apps/host/src/browser/browser-ticket.js";
import { linkPooledMediaPipe } from "../apps/host/src/browser/managed-pool-home.js";
import { RunnerBrowserHub } from "../apps/host/src/browser/runner-browser-hub.js";
import {
  BrowserRuntimeRelayToHostMessageSchema,
  RunnerBrowserRuntimeRouter,
} from "../apps/host/src/browser/runner-browser-runtime.js";
import { registerMediaRoutes } from "../apps/host/src/media/media-routes.js";

interface RealHost {
  readonly agentUrl: string;
  readonly adminUrl: string;
  readonly relay: { readonly host: string; readonly port: number };
  readonly hostId: string;
  /** PEM paths copied from the run host. */
  readonly hostKeyFile: string;
  /** The relay's own key's public half (PEM), pinned beside the host key. */
  readonly relayKeyFile: string;
  readonly provisionerKeyFile: string;
  /** Unused from round G: the agent makes the slot's profile itself. */
  readonly profilePath?: string;
  readonly egress: Record<string, string>;
  /** The page the proof types into: served by the run's own upstream proxy. */
  readonly formUrl: string;
  readonly saveAfterSeconds: number;
  readonly results: string;
}

/** Decodes a picture with the Host's own image library. */
const sharp = createRequire(new URL("../apps/host/package.json", import.meta.url))("sharp") as (
  input: Buffer,
) => {
  raw(): {
    toBuffer(options: { resolveWithObject: true }): Promise<{
      data: Buffer;
      info: { width: number; height: number; channels: number };
    }>;
  };
};

/** The page's colour at three quarters of its height, in one JPEG picture. */
async function colourAt(jpeg: Buffer): Promise<string> {
  const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
  const offset = (Math.floor(info.height * 0.75) * info.width + (info.width >> 1)) * info.channels;
  const [red, green, blue] = [data[offset]!, data[offset + 1]!, data[offset + 2]!];
  if (green > 90 && red < 70 && blue < 110) return "green";
  if (blue > 150 && red < 80 && green < 120) return "blue";
  if (red > 230 && green > 230 && blue > 230) return "white";
  return "other";
}

const configFile = process.env.OPENSTEER_POOL_REAL_HOST;
const real = configFile ? (JSON.parse(readFileSync(configFile, "utf8")) as RealHost) : undefined;

function emit(row: Record<string, unknown>) {
  appendFileSync(real!.results, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
}

/** An Ed25519 key and a self-signed certificate, as the provisioner hands a Home its relay key. */
function relayIdentity(directory: string, name: string) {
  const key = join(directory, `${name}.pem`);
  const cert = join(directory, `${name}.crt`);
  execFileSync("openssl", ["genpkey", "-algorithm", "ed25519", "-out", key]);
  execFileSync("openssl", [
    "req",
    "-x509",
    "-new",
    "-key",
    key,
    "-subj",
    "/CN=home",
    "-days",
    "2",
    "-out",
    cert,
  ]);
  const pem = readFileSync(key, "utf8");
  return {
    key: pem,
    certificate: readFileSync(cert, "utf8"),
    spki: createPublicKey(createPrivateKey(pem))
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
}

const spkiOf = (key: KeyObject) =>
  (key.type === "public" ? key : createPublicKey(key))
    .export({ format: "der", type: "spki" })
    .toString("base64");

describe.skipIf(!real)("our runtime in a real pool guest", () => {
  it("adopts a person's draft and an agent's page after a wake from disk, and refuses what it must", async () => {
    const r = real!;
    const directory = mkdtempSync(join(tmpdir(), "opensteer-pool-proof-"));
    const provisionerKey = createPrivateKey(readFileSync(r.provisionerKeyFile, "utf8"));
    const hostKey = createPublicKey(readFileSync(r.hostKeyFile, "utf8"));
    const relayHostKey = createPublicKey(readFileSync(r.relayKeyFile, "utf8"));
    const admin = (request: Parameters<typeof callBrowserPoolAgentAdmin>[1]) =>
      callBrowserPoolAgentAdmin(
        { url: r.adminUrl, provisionerKey, host: r.hostId, hostKey, timeoutMs: 120_000 },
        request,
      );
    // This script plays both parts (round D, D2). The Home's part: it makes its three keys,
    // which never leave it, and hands the provisioner their public halves.
    const home = generateKeyPairSync("ed25519");
    const tickets = generateKeyPairSync("ed25519");
    const relayKey = relayIdentity(directory, "home-relay");
    const homeKeys = {
      homeKey: home.privateKey,
      relayKey: relayKey.key,
      relayCertificate: relayKey.certificate,
      ticketKey: { keyId: "host-v1", key: tickets.privateKey },
    };
    const registration = managedBrowserPoolRegistration(homeKeys);
    const otherHome = relayIdentity(directory, "other-relay");
    const slotId = `proof-${Date.now()}`;
    const term = Math.floor(Date.now() / 1000);
    const created = await admin({
      op: "create",
      slotId,
      term,
      // The provisioner's part: the slot, from the Home's public keys.
      ...registration,
      // Round G: the agent makes the slot's profile under its root.
      guest: { vcpus: 2, memoryMib: 2048, profileMib: 2048, egress: r.egress as never },
    });
    if (created.op !== "create")
      throw new Error(`The slot was not created: ${JSON.stringify(created)}`);
    // What the provisioner hands the Home: public material only. A restarted Home makes its
    // clients again from it and its own keys.
    const homeParts = () =>
      managedBrowserPool(
        {
          kind: "managed-pool",
          agentUrl: r.agentUrl,
          slotId,
          term,
          agentKey: created.slot.controlKey,
          hostKey: spkiOf(hostKey),
          relay: { ...r.relay, relayHostKey: spkiOf(relayHostKey) },
        },
        homeKeys,
      );
    let parts = homeParts();
    const endpoint = (overrides: Partial<Parameters<typeof openPoolRelay>[0]> = {}) => ({
      host: r.relay.host,
      port: r.relay.port,
      relayHostKey,
      controlKey: createPublicKey({
        key: Buffer.from(created.slot.controlKey, "base64"),
        format: "der",
        type: "spki",
      }),
      relayKey: relayKey.key,
      relayCertificate: relayKey.certificate,
      slot: slotId,
      term,
      ...overrides,
    });
    const refusal = (opening: Promise<{ socket: { destroy(): void } }>) =>
      opening.then(
        (tunnel) => {
          tunnel.socket.destroy();
          return "opened";
        },
        (error: unknown) => (error instanceof PoolRelayRefused ? error.code : String(error)),
      );
    // Every start's install, kept for the replay check at the end.
    const installs: { control: unknown; signature: string }[] = [];
    const keepInstalls = (controller: typeof parts.controller) => {
      const apply = controller.apply.bind(controller);
      controller.apply = async (call) => {
        const result = await apply(call);
        if (call.kind === "start" && result.control && result.signature)
          installs.push({ control: result.control, signature: result.signature });
        return result;
      };
    };
    keepInstalls(parts.controller);
    const fixture = await createStoreFixture();
    const task = await fixture.startRunFixture("pool-proof");
    const { database, store } = fixture;
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", task.runnerId)
      .execute();
    const errors: string[] = [];
    const report = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(message);
      process.stderr.write(`POOLPROOF ${message}\n`);
    };
    const newCoordinator = () =>
      new BrowserPoolCoordinator({
        database,
        runnerId: task.runnerId,
        runtimeId: "browser-main",
        slotId,
        term,
        runtime: parts.runtime,
        controller: parts.controller,
        retryMs: 500,
        callTimeoutMs: 60_000,
        onError: (error) => report(error),
      });
    let coordinator = newCoordinator();
    // The guest starts (our runtime and Chromium boot) and the Home installs its fence.
    let mark = performance.now();
    process.stderr.write("POOLPROOF recover\n");
    await coordinator.recover();
    process.stderr.write("POOLPROOF recovered\n");
    emit({
      kind: "proof-start",
      ms: Math.round(performance.now() - mark),
      state: (await parts.runtime.poolState())?.phase,
    });
    expect(await parts.runtime.poolState()).toMatchObject({ phase: "running" });
    // Round D, D3: two keys. The relay presents its own key, not the host's signing key, so a
    // Home that pinned the host key in its place refuses the relay before sending anything.
    expect(hostKey.equals(relayHostKey)).toBe(false);
    expect(await refusal(openPoolRelay(endpoint({ relayHostKey: hostKey })))).toBe("relay-key");
    // The Runner's side: its browser relay over the bridge, which reaches the guest by tunnels.
    const bridge = new LocalBrowserRuntimeBridge({
      transport: parts.transport,
      runtimeId: "browser-main",
    });
    // The guest offers local profiles on its profile disk; the person's tab is one of them.
    const capabilities = await bridge.capabilities();
    const localProfiles = new BrowserLocalProfiles({
      deploymentId: task.deploymentId,
      repository: store,
      baseUrl: new URL("http://127.0.0.1"),
    });
    const runner = new BrowserModuleRelay(bridge);
    const fence = RunnerAuxiliaryFrameFenceSchema.parse({
      runnerId: task.runnerId,
      bootId: `rbt_${randomUUID()}`,
      connectionId: `rcn_${randomUUID()}`,
      connectionLeaseId: `rls_${randomUUID()}`,
      connectionGeneration: 1,
      auxiliaryStreamId: `rax_${randomUUID()}`,
      module: "browser",
    });
    const { auxiliaryStreamId, module: _module, ...primaryFence } = fence;
    const hub = new RunnerBrowserHub();
    const runnerPeer = {
      id: "pool-runner",
      close: () => runner.detach(),
      send: (message: unknown) => runner.handleFrame(Buffer.from(JSON.stringify(message)), false),
    };
    hub.attach(runnerPeer, {
      auxiliaryStreamId,
      fence,
      streamLeaseExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      identity: {
        ...primaryFence,
        fence: primaryFence,
        allowedModules: ["agents", "browser"],
        capabilities: [],
        environmentIds: [task.environmentId],
        personalRemoteAccessGeneration: null,
        runnerKind: "main",
        name: "Pool guest",
        runtimeVersion: "proof",
        modules: {
          browser: {
            runtimeId: "browser-main",
            ...capabilities,
            cdpBoundary: 1,
            sharedControl: 1,
            navigationVersion: 1,
            navigationAttributionVersion: 1,
            tabRestoreVersion: 1,
            surfaceState: 1,
            popupFollowVersion: 1,
          },
        },
      },
    } as never);
    // The router listens before the Runner reports its profile inventory.
    const router = new RunnerBrowserRuntimeRouter({ registry: hub, localProfiles } as never);
    await runner.attach({
      fence,
      browserWireVersion: 2,
      // The pooled runtime trusts only its boot's ticket key; this is the same key.
      browserAttachPublicKeys: [
        {
          keyId: "host-v1",
          publicKeyPem: createPublicKey(tickets.privateKey)
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
      ],
      send: async (frame: Buffer | string, binary: boolean) => {
        if (binary) throw new Error("The browser relay carries no binary frames.");
        const message = BrowserRuntimeRelayToHostMessageSchema.parse(JSON.parse(String(frame)));
        if (message.type !== "runner.auxiliary.heartbeat")
          await hub.handleMessage(runnerPeer, message);
      },
    } as never);
    // The pooled target is the Runner's, with this Home's coordinator for its pool.
    const targetResolver = {
      placements: (ids?: never) => router.placements(ids),
      resolve: (placement: never) => {
        const target = router.resolve(placement);
        return target ? Object.assign(Object.create(target), { main: true }) : target;
      },
    };
    const newService = () => {
      const mediaHub: MediaHub = new MediaHub(mediaRouter((): BrowserService => service));
      const service = new BrowserService({
        media: mediaHub,
        deploymentId: task.deploymentId,
        hostOrigin: new URL("http://127.0.0.1"),
        personal: true,
        pools: new Map([[task.runnerId, coordinator]]),
        localProfiles,
        tabs: new TabStore(database),
        tabPlaces: { write: async () => false, notice: () => {} },
        repository: personalBrowserRepository(store),
        signer: new BrowserAttachTicketSigner({ keyId: "host-v1", privateKey: tickets.privateKey }),
        onError: (error) => report(error),
        onSessionsChanged: () => {},
        targetResolver: targetResolver as never,
      });
      return service;
    };
    /**
     * A Home's media link (`/v1/media`), served from the fixture's Home hub. The guest's
     * runtime pipe feeds that hub as the product's pooled relay feeds it (`linkPooledMediaPipe`).
     */
    const serveMedia = async (browser: BrowserService) => {
      const app = fastify();
      const login = createId("authSession");
      registerMediaRoutes(app, {
        hub: browser.media,
        authenticator: {
          authenticateSession: async () => ({ id: login, user: { id: task.userId } }),
        },
      });
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const pipe = linkPooledMediaPipe({
        bridge,
        mediaHub: browser.media,
        runnerId: task.runnerId,
        running: () => coordinator.activeGuest() !== null,
      });
      return {
        url: `${address.replace("http://", "ws://")}/v1/media`,
        close: async () => {
          pipe.close();
          await app.close();
        },
      };
    };
    let service = newService();
    let mediaLink = await serveMedia(service);
    /**
     * Round F, item 1: the Home process stops and a new one starts against the same database:
     * its browser service, media link, pool coordinator, agent client and runtime channel are all
     * new. The Runner (another process) and its connection registry stay.
     */
    const restartHome = async () => {
      await mediaLink.close();
      await service.close();
      coordinator.close();
      parts = homeParts();
      keepInstalls(parts.controller);
      coordinator = newCoordinator();
      await coordinator.recover();
      service = newService();
      mediaLink = await serveMedia(service);
      await service.initialize();
      await vi.waitFor(
        () => expect(service.isPlacementReady(task.runnerId, "browser-main")).toBe(true),
        { timeout: 60_000 },
      );
    };
    const parkedTier = async () => {
      const listed = await admin({ op: "list" });
      return listed.op === "list"
        ? (listed.slots.find((slot) => slot.slotId === slotId)?.parked?.tier ?? null)
        : null;
    };
    try {
      await service.initialize();
      await vi.waitFor(
        () => expect(service.isPlacementReady(task.runnerId, "browser-main")).toBe(true),
        { timeout: 60_000 },
      );
      const profile = await store.createBrowserProfile({
        name: "Saved browser",
        ownerId: task.userId,
        homeRunnerId: task.runnerId,
        idempotencyKey: "proof-profile",
      });
      // A person's tab with a form, typed into and not sent. It is a guest identity: the form
      // is served over plain HTTP, which a persistent profile upgrades to HTTPS (and the run
      // has no HTTPS page of its own).
      const person = await service.openTab(task.userId, {
        type: "browser.tab.open",
        identity: { kind: "guest" },
        placement: { kind: "runner", runnerId: task.runnerId },
        url: r.formUrl,
        idempotencyKey: "proof-person",
      } as never);
      // A person's tab from a local profile on the guest's profile disk.
      const saved = await service.openTab(task.userId, {
        type: "browser.tab.open",
        identity: { kind: "profile", profileId: profile.id },
        placement: { kind: "runner", runnerId: task.runnerId },
        url: "https://example.com/?profile",
        idempotencyKey: "proof-profile-tab",
      } as never);
      const agentRun = {
        agentBindingId: `run:${task.runId}`,
        ownerId: task.userId,
        environmentId: task.environmentId,
        threadId: task.threadId,
      };
      const agent = await service.openAgentTab(agentRun, {
        identity: { kind: "guest", computer: task.runnerId },
        url: "https://example.com/",
        operationKey: "proof-agent",
      });
      const documentOf = (sessionId: string, tabId: string) =>
        service.pageInventory(BrowserSessionIdSchema.parse(sessionId))?.records.get(tabId as never)
          ?.documentId;
      const recordOf = (sessionId: string, tabId: string) =>
        JSON.stringify(
          service
            .pageInventory(BrowserSessionIdSchema.parse(sessionId))
            ?.records.get(tabId as never) ?? null,
        );
      // Each tab is on its own page (not the blank document before it) before anything is kept.
      await vi
        .waitFor(
          () => expect(recordOf(person.sessionId, person.tabId)).toContain("Pool proof form"),
          { timeout: 60_000 },
        )
        .catch((error: unknown) => {
          emit({ kind: "proof-person-page", record: recordOf(person.sessionId, person.tabId) });
          throw error;
        });
      await vi.waitFor(
        () => expect(recordOf(agent.sessionId, agent.tabId)).toContain("Example Domain"),
        {
          timeout: 60_000,
        },
      );
      // Decision 8: Chromium's sandbox, read from its running renderers in the guest.
      const opened = await parts.transport.open();
      const sandbox = await requestOverTunnel(opened.socket, {
        method: "GET",
        path: "/v1/pool/sandbox",
        headers: { "x-opensteer-browser-bridge-token": opened.bridgeToken },
        maximumBytes: 64 * 1024,
      });
      emit({ kind: "proof-sandbox", status: sandbox.status, report: JSON.parse(sandbox.text) });
      // Evidence, not a gate (D4): read from the running browser's renderers.
      const report = JSON.parse(sandbox.text) as {
        sandboxed: boolean;
        renderers: { seccomp: number; noNewPrivs: boolean; nspid: number[] }[];
      };
      expect(report.sandboxed).toBe(true);
      expect(report.renderers.length).toBeGreaterThan(0);
      for (const renderer of report.renderers) {
        expect(renderer).toMatchObject({ seccomp: 2, noNewPrivs: true });
        // A pid namespace of its own (its pid is known in at least two namespaces).
        expect(renderer.nspid.length).toBeGreaterThanOrEqual(2);
      }
      emit({ kind: "proof-pages", person: recordOf(person.sessionId, person.tabId).slice(0, 300) });
      await vi.waitFor(
        () => expect(recordOf(saved.sessionId, saved.tabId)).toContain("Example Domain"),
        { timeout: 60_000 },
      );
      const before = {
        person: documentOf(person.sessionId, person.tabId),
        agent: documentOf(agent.sessionId, agent.tabId),
        profile: documentOf(saved.sessionId, saved.tabId),
      };
      /**
       * A person's view of the tab on the Home's media link: it subscribes, acknowledges every
       * frame as a viewer does at decoder output, and keeps each frame's JPEG (after its header).
       */
      const viewPictures = async (pictures: Buffer[]) => {
        const socket = new WebSocket(mediaLink.url);
        await new Promise<void>((resolve, reject) => {
          socket.once("open", () => resolve());
          socket.once("error", reject);
        });
        socket.on("message", (raw) => {
          const record = rawDataBuffer(raw);
          if (peekMediaRecord(record).type !== MediaRecordType.FRAME) return;
          const header = readFrameHeader(record);
          socket.send(encodeAckRecord(header.stream, header.epoch, header.sequence));
          if (header.codec === MediaCodec.JPEG)
            pictures.push(Buffer.from(record.subarray(MEDIA_FRAME_HEADER_BYTES)));
        });
        socket.send(
          encodeControlRecord({
            type: MediaRecordType.SUBSCRIBE,
            stream: 0,
            body: {
              requestId: randomUUID(),
              target: { kind: "browser", sessionId: person.sessionId, surfaceId: person.tabId },
              mode: "control",
              maxLongSide: 1920,
              viewLongSide: 1280,
            },
          }),
        );
        return socket;
      };
      // A control viewer of the person's tab. Its socket carries input and the tab's facts and is
      // never sent binary; its pictures travel only over the media link.
      const watch = () => {
        let open = true;
        const messages: { type?: string; surfaceId?: string }[] = [];
        let binary = 0;
        const pictures: Buffer[] = [];
        let media: WebSocket | undefined;
        const attaching = service.attach(
          task.userId,
          BrowserSessionIdSchema.parse(person.sessionId),
          {
            id: `viewer-${randomUUID()}`,
            isOpen: () => open,
            close: () => {
              open = false;
            },
            send: async (data, isBinary) => {
              if (isBinary) binary += 1;
              else messages.push(JSON.parse(String(data)) as { type?: string; surfaceId?: string });
            },
          },
          { authSessionId: createId("authSession"), mode: "control", signedIn: async () => true },
        );
        /** The viewer follows the tab: the Home sent it the tab's surface facts, and no picture. */
        const surfaced = async () => {
          await vi.waitFor(
            () =>
              expect(
                messages.some(
                  (message) =>
                    message.type === "browser.surface" && message.surfaceId === person.tabId,
                ),
              ).toBe(true),
            { timeout: 30_000 },
          );
          expect(binary).toBe(0);
        };
        /** The viewer subscribes on the media link and has a picture of the tab. */
        const pictured = async () => {
          media ??= await viewPictures(pictures);
          await vi.waitFor(() => expect(pictures.length).toBeGreaterThan(0), { timeout: 30_000 });
        };
        return {
          attaching,
          surfaced,
          pictured,
          pictures,
          close: () => {
            open = false;
            media?.close();
          },
        };
      };
      const type = async (attached: Awaited<ReturnType<typeof service.attach>>, text: string) => {
        for (const character of text) {
          const key = {
            type: "input.key",
            surfaceId: person.tabId,
            key: character,
            code: character === " " ? "Space" : `Key${character.toUpperCase()}`,
            modifiers: [],
            text: character,
          };
          await attached.handle(Buffer.from(JSON.stringify({ ...key, action: "down" })), false);
          await attached.handle(Buffer.from(JSON.stringify({ ...key, action: "up" })), false);
        }
      };
      // The page is blue for exactly "unsent draft" and green for exactly "unsent draftx".
      const latestColour = async (pictures: readonly Buffer[]) => {
        const latest = pictures.at(-1);
        return latest ? colourAt(latest) : undefined;
      };
      const first = watch();
      const viewing = await first.attaching;
      await viewing.handle(
        Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: person.tabId })),
        false,
      );
      await first.surfaced();
      await first.pictured();
      await type(viewing, "unsent draft");
      // The draft is on the page before anything is parked.
      await vi.waitFor(async () => expect(await latestColour(first.pictures)).toBe("blue"), {
        timeout: 30_000,
        interval: 250,
      });
      viewing.close();
      first.close();
      // The agent's Run lets go of its page (the ordinary way), then the browser idles and parks.
      await service.detachAgentSessionsForBinding(agentRun.agentBindingId);
      await vi.waitFor(() => expect(coordinator.gate.held).toBe(0), { timeout: 30_000 });
      const sessions = [person.sessionId, agent.sessionId, saved.sessionId].sort();
      const adoptedAll = async (epoch: number) => {
        const slot = await readBrowserPoolSlot(database, task.runnerId);
        expect(slot).toMatchObject({ phase: "running", epoch });
        const outcome = slot?.outcome as { adopted?: string[]; lost?: unknown[] } | null;
        expect(outcome?.lost).toEqual([]);
        expect([...(outcome?.adopted ?? [])].sort()).toEqual(sessions);
        return outcome;
      };
      // Round F, item 1: parked in memory, the Home restarts, and a viewer wakes it.
      mark = performance.now();
      expect(await coordinator.tryPark()).toBe("parked");
      emit({ kind: "proof-park", tier: "memory", ms: Math.round(performance.now() - mark) });
      mark = performance.now();
      await restartHome();
      const restartMs = performance.now() - mark;
      const tierAtWake = await parkedTier();
      mark = performance.now();
      const fromMemory = watch();
      const awake = await fromMemory.attaching;
      await awake.handle(
        Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: person.tabId })),
        false,
      );
      await fromMemory.surfaced();
      const memorySurfaceMs = performance.now() - mark;
      await fromMemory.pictured();
      const memoryFrameMs = performance.now() - mark;
      expect(tierAtWake).toBe("memory");
      expect(documentOf(person.sessionId, person.tabId)).toBe(before.person);
      expect(documentOf(agent.sessionId, agent.tabId)).toBe(before.agent);
      expect(documentOf(saved.sessionId, saved.tabId)).toBe(before.profile);
      await vi.waitFor(async () => expect(await latestColour(fromMemory.pictures)).toBe("blue"), {
        timeout: 30_000,
        interval: 250,
      });
      const memoryOutcome = await adoptedAll(2);
      emit({
        kind: "proof-wake",
        from: "memory",
        home_restarted: true,
        home_restart_ms: Math.round(restartMs),
        tier_at_wake: tierAtWake,
        surface_ms: Math.round(memorySurfaceMs),
        first_frame_ms: Math.round(memoryFrameMs),
        same_documents: true,
        draft_after_wake: true,
        outcome: memoryOutcome,
      });
      awake.close();
      fromMemory.close();
      // Then parked again, and saved to disk.
      await vi.waitFor(() => expect(coordinator.gate.held).toBe(0), { timeout: 30_000 });
      mark = performance.now();
      expect(await coordinator.tryPark()).toBe("parked");
      emit({ kind: "proof-park", tier: "disk", ms: Math.round(performance.now() - mark) });
      expect(await refusal(openPoolRelay(endpoint()))).toBe("parked");
      await vi.waitFor(
        async () => {
          const listed = await admin({ op: "list" });
          const summary =
            listed.op === "list" ? listed.slots.find((slot) => slot.slotId === slotId) : undefined;
          expect(JSON.stringify(summary)).toContain('"disk"');
        },
        { timeout: (r.saveAfterSeconds + 60) * 1000, interval: 1_000 },
      );
      // A second Home's key cannot open the relay to this slot, parked or not.
      expect(
        await refusal(
          openPoolRelay(
            endpoint({ relayKey: otherHome.key, relayCertificate: otherHome.certificate }),
          ),
        ),
      ).toBe("refused");
      // Round F, item 1: saved to disk, the Home restarts, and a viewer wakes it.
      mark = performance.now();
      await restartHome();
      const diskRestartMs = performance.now() - mark;
      expect(await parkedTier()).toBe("disk");
      // The wake: a viewer of the person's tab.
      mark = performance.now();
      const second = watch();
      const woken = await second.attaching;
      const wakeMs = performance.now() - mark;
      await woken.handle(
        Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: person.tabId })),
        false,
      );
      await second.surfaced();
      const surfaceMs = performance.now() - mark;
      await second.pictured();
      const firstFrameMs = performance.now() - mark;
      // The same documents were adopted.
      expect(documentOf(person.sessionId, person.tabId)).toBe(before.person);
      expect(documentOf(agent.sessionId, agent.tabId)).toBe(before.agent);
      expect(documentOf(saved.sessionId, saved.tabId)).toBe(before.profile);
      // The draft came back as it was: the woken page is blue.
      await vi.waitFor(async () => expect(await latestColour(second.pictures)).toBe("blue"), {
        timeout: 30_000,
        interval: 250,
      });
      // A new key reaches the page it was meant for: with the draft it makes "unsent draftx".
      await type(woken, "x");
      await vi.waitFor(async () => expect(await latestColour(second.pictures)).toBe("green"), {
        timeout: 30_000,
        interval: 250,
      });
      const edited = performance.now() - mark;
      const slot = await readBrowserPoolSlot(database, task.runnerId);
      emit({
        kind: "proof-wake",
        from: "disk",
        home_restarted: true,
        home_restart_ms: Math.round(diskRestartMs),
        attach_ms: Math.round(wakeMs),
        surface_ms: Math.round(surfaceMs),
        first_frame_ms: Math.round(firstFrameMs),
        edited_frame_ms: Math.round(edited),
        same_documents: true,
        draft_before_park: true,
        draft_after_wake: true,
        new_key_after_wake: true,
        outcome: slot?.outcome ?? null,
      });
      // Round D, D3: three sessions adopted, none lost (round F: after a Home restart).
      await adoptedAll(3);
      // An HTTPS request from a page after the wake.
      // (The agent's Run let go before the park, so this page is a person's.)
      const https = await service.openTab(task.userId, {
        type: "browser.tab.open",
        identity: { kind: "guest" },
        placement: { kind: "runner", runnerId: task.runnerId },
        url: "https://example.com/?after-wake",
        idempotencyKey: "proof-https",
      } as never);
      await vi.waitFor(
        () => expect(recordOf(https.sessionId, https.tabId)).toContain("Example Domain"),
        { timeout: 60_000 },
      );
      const record = service
        .pageInventory(BrowserSessionIdSchema.parse(https.sessionId))
        ?.records.get(https.tabId as never);
      emit({ kind: "proof-https", page: JSON.stringify(record).slice(0, 400) });
      woken.close();
      second.close();
    } finally {
      await mediaLink.close().catch(() => undefined);
      await service.close().catch(() => undefined);
      coordinator.close();
      runner.detach();
    }
    // An install replayed from an earlier start is refused by a fresh guest.
    const status = await parts.controller.status(slotId, term);
    const restarted = await parts.controller.apply({
      id: randomUUID(),
      slotId,
      term,
      kind: "stop",
      expect: {
        instance: status.instance,
        epoch: status.epoch,
        phase: status.phase,
        savedStateId: status.savedState?.id ?? null,
      },
    });
    const fresh = await parts.controller.apply({
      id: randomUUID(),
      slotId,
      term,
      kind: "start",
      expect: {
        instance: restarted.status.instance,
        epoch: restarted.status.epoch,
        phase: restarted.status.phase,
        savedStateId: null,
      },
    });
    expect(fresh.applied).toBe(true);
    const channel = new RelayBrowserPoolRuntimeChannel(parts.transport);
    const replay = await channel
      .controlPool(installs[0]!.control as never, Buffer.from(installs[0]!.signature, "base64"))
      .then(
        () => "applied",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    const after = await channel.poolState();
    emit({ kind: "proof-replay", replay, state: after?.phase ?? null });
    expect(replay).toMatch(/superseded/u);
    expect(after?.phase).toBe("uninstalled");
    emit({ kind: "proof-errors", errors: [...new Set(errors)].slice(0, 20) });
    // Round D, D3: the Home saw no coordinator error.
    expect(errors).toEqual([]);
    // Round D, D2: a new Home for the slot. Its three keys replace the old set in one write.
    const nextHome = generateKeyPairSync("ed25519");
    const nextTickets = generateKeyPairSync("ed25519");
    const nextRelay = relayIdentity(directory, "next-home-relay");
    const nextKeys = {
      homeKey: nextHome.privateKey,
      relayKey: nextRelay.key,
      relayCertificate: nextRelay.certificate,
      ticketKey: { keyId: "host-v1", key: nextTickets.privateKey },
    };
    const nextTerm = term + 1;
    const replaced = await admin({
      op: "replace-key",
      slotId,
      term: nextTerm,
      ...managedBrowserPoolRegistration(nextKeys),
    });
    expect(replaced.op).toBe("replace-key");
    // Straight after it: the old relay key and the old slot key are refused, at either term.
    const oldRelay = [
      await refusal(openPoolRelay(endpoint())),
      await refusal(openPoolRelay(endpoint({ term: nextTerm }))),
    ];
    const oldKey = await parts.controller.status(slotId, nextTerm).then(
      () => "answered",
      (error: unknown) => (error instanceof Error ? error.name : String(error)),
    );
    const next = managedBrowserPool(
      {
        kind: "managed-pool",
        agentUrl: r.agentUrl,
        slotId,
        term: nextTerm,
        agentKey: created.slot.controlKey,
        hostKey: spkiOf(hostKey),
        relay: { ...r.relay, relayHostKey: spkiOf(relayHostKey) },
      },
      nextKeys,
    );
    // The guest did not survive the replacement.
    const afterReplace = await next.controller.status(slotId, nextTerm);
    // The new Home's cold start, installed through the relay with its own keys.
    mark = performance.now();
    const coldStart = await next.controller.apply({
      id: randomUUID(),
      slotId,
      term: nextTerm,
      kind: "start",
      expect: {
        instance: afterReplace.instance,
        epoch: afterReplace.epoch,
        phase: afterReplace.phase,
        savedStateId: null,
      },
    });
    const installed = await next.runtime.controlPool(
      coldStart.control!,
      Buffer.from(coldStart.signature!, "base64"),
    );
    emit({
      kind: "proof-replace-key",
      old_relay: oldRelay,
      old_slot_key: oldKey,
      after_replace: afterReplace.phase,
      cold_start_ms: Math.round(performance.now() - mark),
      installed: installed.phase,
    });
    expect(oldRelay).toEqual(["refused", "refused"]);
    // Round E, E3: refused as unauthenticated, which the client reports as unavailable.
    expect(oldKey).toBe("BrowserPoolAgentUnavailable");
    expect(afterReplace).toMatchObject({ phase: "stopped", savedState: null });
    expect(coldStart.applied).toBe(true);
    expect(installed).toMatchObject({ phase: "running", fence: coldStart.control!.fence });
    await admin({ op: "delete", slotId, term: nextTerm });
    await fixture.close();
  }, 900_000);
});
