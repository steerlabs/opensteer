import { Readable } from "node:stream";
import { z } from "zod";
import type { IntegrationPlatformStore } from "@opensteer/database";
import { OpensteerError, RunnerIdSchema, type RunnerId } from "@opensteer/core";
import type { LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";
import type { IntegrationServerId } from "@opensteer/integration-core/ids";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { SignedTokenClaimsSchema, type SignedTokenService } from "../identity/host-keys.js";
import { join } from "node:path";
import { readVerifiedPluginSnapshot } from "@opensteer/agent-plugins";
const runnerSyncLifetimeSeconds = 15 * 60;
const runnerSyncClaims = SignedTokenClaimsSchema.extend({
  aud: z.literal("opensteer-plugin-sync"),
  runnerId: RunnerIdSchema,
  runnerBootId: z.string().min(1).max(255),
});
const computerClaims = SignedTokenClaimsSchema.extend({
  aud: z.literal("computer-plugin-package"),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  serverId: z.string(),
  runnerId: RunnerIdSchema,
  launchDigest: z.string(),
});
export class PluginPackageService {
  readonly #computer: { tokens: SignedTokenService; store: IntegrationPlatformStore } | undefined;
  readonly #directory: string;
  readonly #tokens: SignedTokenService;
  readonly #runnerConnected: (runnerId: RunnerId, runnerBootId: string) => boolean;
  readonly #pluginVersions: () => Promise<readonly { readonly digest: string }[]>;
  constructor(options: {
    snapshotDirectory: string;
    tokens: SignedTokenService;
    computer?: { tokens: SignedTokenService; store: IntegrationPlatformStore };
    runnerConnected: (runnerId: RunnerId, runnerBootId: string) => boolean;
    pluginVersions: () => Promise<readonly { readonly digest: string }[]>;
  }) {
    this.#computer = options.computer;
    this.#directory = options.snapshotDirectory;
    this.#tokens = options.tokens;
    this.#runnerConnected = options.runnerConnected;
    this.#pluginVersions = options.pluginVersions;
  }
  issueRunnerSyncToken(runnerId: RunnerId, runnerBootId: string) {
    const token = this.#tokens.issue(
      { aud: "opensteer-plugin-sync", runnerId, runnerBootId },
      runnerSyncLifetimeSeconds,
    );
    const { exp } = this.#tokens.verify(token, runnerSyncClaims);
    return { token, tokenExpiresAt: new Date(exp * 1_000).toISOString() };
  }
  computerSource(serverId: IntegrationServerId, runnerId: RunnerId, launch: LocalMcpLaunch) {
    if (!this.#computer || !launch.packageDigest) return undefined;
    return {
      token: this.#computer.tokens.issue(
        {
          aud: "computer-plugin-package",
          serverId,
          runnerId,
          digest: launch.packageDigest,
          launchDigest: localMcpLaunchDigest(launch),
        },
        300,
      ),
    };
  }
  async computerSnapshot(token: string, digest: string) {
    if (!this.#computer) throw new Error("Computer package delivery unavailable");
    const claims = this.#computer.tokens.verify(token, computerClaims);
    const server = await this.#computer.store.localMcp.get(claims.serverId as IntegrationServerId);
    if (
      claims.digest !== digest ||
      !server ||
      server.status === "disabled" ||
      server.runnerId !== claims.runnerId ||
      server.launchDigest !== claims.launchDigest ||
      server.approvedLaunchDigest !== claims.launchDigest
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "Package launch is not approved on this computer",
      });
    return this.#files(digest);
  }
  async #files(digest: string) {
    const files = await readVerifiedPluginSnapshot(join(this.#directory, digest), digest);
    return files.map(({ path, mode, bytes }) => ({
      path,
      mode,
      content: bytes.toString("base64"),
    }));
  }
  async stream(token: string, digest: string, computer = false) {
    const files = computer
      ? await this.computerSnapshot(token, digest)
      : await this.snapshot(token, digest);
    return Readable.from(
      (function* () {
        yield "[";
        for (let index = 0; index < files.length; index += 1) {
          if (index) yield ",";
          yield JSON.stringify(files[index]);
        }
        yield "]";
      })(),
    );
  }
  async snapshot(token: string, digest: string) {
    try {
      const { runnerId, runnerBootId } = this.#tokens.verify(token, runnerSyncClaims);
      if (
        /^[a-f0-9]{64}$/u.test(digest) &&
        this.#runnerConnected(runnerId, runnerBootId) &&
        (await this.#pluginVersions()).some((version) => version.digest === digest)
      ) {
        const files = await this.#files(digest);
        if (this.#runnerConnected(runnerId, runnerBootId)) return files;
      }
    } catch {
      // The same response covers invalid credentials and unavailable packages.
    }
    throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
  }
}
