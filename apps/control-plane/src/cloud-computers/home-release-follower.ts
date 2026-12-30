import type { Kysely } from "kysely";
import { z } from "zod";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { requireReleaseProof } from "./home-release-proof.js";
import {
  beyondRestore,
  findHomeRelease,
  newerVersion,
  ReleasedRunnerSchema,
  RestoreReadSchema,
  type FollowedReleaseSchema,
  type HomeRelease,
  type RestoreRead,
} from "./home-releases.js";

const releases = "https://github.com/steerlabs/opensteer/releases";
const digest = z.string().regex(/^[0-9a-f]{64}$/u);

/** The signed Home list. Its version can exist before either desktop app. */
const releaseListSchema = z.object({
  channel: z.literal("beta"),
  tag: z.string(),
  version: z.string(),
  sourceSha: z.string().regex(/^[0-9a-f]{40}$/u),
  assets: z.object({
    "opensteer-home.sh": digest,
    "opensteer-runner-linux-amd64.tar.gz": digest.optional(),
  }),
  home: z.object({
    images: z.strictObject({
      host: z.string(),
      gateway: z.string(),
      "channel-runtime": z.string(),
    }),
    restore: RestoreReadSchema,
    guard: z.unknown().optional(),
    runner: ReleasedRunnerSchema.optional(),
    // The images of a browser beside the Home. A release that names them knows how to run it.
    ownBrowser: z
      .object({ "browser-runtime": z.string(), "browser-egress": z.string() })
      .optional(),
  }),
});

/** Why a release is given to nobody. The operator reads it. */
class Refusal extends Error {}
class FailedTrial extends Refusal {}

// Only fixed reasons from the signed list reach the operator's alarm.
const trialFailure = z.enum([
  "images",
  "setup",
  "migration",
  "startup",
  "data",
  "gateway",
  "timeout",
]);

export interface FollowerOptions {
  readonly database: Kysely<ControlPlaneDatabaseSchema>;
  readonly configured: HomeRelease;
  readonly restoreRead: RestoreRead;
  readonly now?: () => Date;
  readonly fetch?: typeof fetch;
  readonly requireProof?: typeof requireReleaseProof;
}

/**
 * Looks for a newer Home on the public list and, when everything about it holds, names it as the
 * one every Cloud Computer is given. Returns what is news, or undefined.
 * A signed failed trial holds that version. Other refusals are checked again on the next look.
 */
export async function followHomeReleases(options: FollowerOptions) {
  const { database, configured, restoreRead } = options;
  const now = options.now?.() ?? new Date();
  const current = await findHomeRelease(database, { release: configured, restoreRead });
  const known = new Map(
    (await database.selectFrom("homeReleases").select(["version", "state", "why"]).execute()).map(
      (row) => [row.version, row],
    ),
  );
  const [version] = published(await read(options, `${releases}.atom`, 1_000_000))
    .filter(
      (found) =>
        (!current || newerVersion(found, current.version)) && known.get(found)?.state !== "held",
    )
    .sort((left, right) => (newerVersion(left, right) ? -1 : 1));
  if (!version) return undefined;
  const before = known.get(version);

  const outcome = await check(options, version).then(
    ({ release, sourceSha }) => ({
      release: JSON.stringify(release),
      sourceSha,
      state: "named" as const,
      why: null,
      namedAt: now,
    }),
    (error: unknown) => ({
      release: null,
      sourceSha: null,
      state: error instanceof FailedTrial ? ("held" as const) : ("refused" as const),
      why:
        error instanceof Refusal
          ? error.message
          : "It could not be read. The next look tries again.",
      namedAt: null,
    }),
  );
  const { numInsertedOrUpdatedRows } = await database
    .insertInto("homeReleases")
    .values({ version, lookedAt: now, ...outcome })
    // Meanwhile an operator may have held it, or another replica named it. Both stay. So does one
    // that another replica gives out by its settings, when this look only refuses it.
    .onConflict((conflict) => {
      const update = conflict
        .column("version")
        .doUpdateSet({ lookedAt: now, updateAlarms: "{}", ...outcome })
        .where("homeReleases.state", "=", "refused");
      return outcome.namedAt ? update : update.where("homeReleases.namedAt", "is", null);
    })
    .executeTakeFirstOrThrow();
  if (!numInsertedOrUpdatedRows) return undefined;
  if (before?.state === "refused" && before.why === outcome.why) return undefined;
  return { version, state: outcome.state, why: outcome.why };
}

/** Only the Home links. The same feed also carries desktop Betas and their notes. */
function published(atom: Uint8Array): string[] {
  const link =
    /<link\b[^>]*\bhref="https:\/\/github\.com\/steerlabs\/opensteer\/releases\/tag\/home-v(\d+\.\d+\.\d+)"/gu;
  const feed = new TextDecoder()
    .decode(atom)
    .replaceAll(/<content\b[^>]*?(?:\/>|>.*?<\/content>)/gsu, "");
  return [...feed.matchAll(link)].map(([, version]) => version!);
}

async function check(options: FollowerOptions, version: string) {
  const tag = `home-v${version}`;
  const files = `${releases}/download/${tag}`;
  const list = await read(options, `${files}/release.json`, 100_000);
  const proof = await read(options, `${files}/release.json.sigstore.json`, 100_000).catch(() => {
    throw new Refusal("It carries no proof of where it was made.");
  });
  try {
    (options.requireProof ?? requireReleaseProof)(
      list,
      JSON.parse(new TextDecoder().decode(proof)),
    );
  } catch {
    throw new Refusal("Its proof does not show that our own release workflow made it.");
  }

  const { assets, home, sourceSha, ...named } = releaseListSchema.parse(
    JSON.parse(new TextDecoder().decode(list)),
  );
  if (named.version !== version) throw new Refusal("Its list names another version.");
  if (named.tag !== tag) throw new Refusal("Its list names another release.");
  if (home.guard !== "passed") {
    const reason = trialFailure.safeParse(home.guard);
    throw new FailedTrial(
      reason.success
        ? `The Home trial failed at ${reason.data}. This release is held.`
        : "No successful Home trial was signed. This release is held.",
    );
  }
  const beyond = beyondRestore(home.restore, options.restoreRead);
  if (beyond) throw new Refusal(beyond);
  for (const [name, image] of Object.entries({ ...home.images, ...home.ownBrowser }))
    await requireImage(options, name, version, image);
  if (home.runner && home.runner.sha256 !== assets["opensteer-runner-linux-amd64.tar.gz"])
    throw new Refusal("Its list names two different Runners.");
  return {
    sourceSha,
    release: {
      version,
      installerUrl: `${files}/opensteer-home.sh`,
      installerSha256: assets["opensteer-home.sh"],
      // A Cloud Computer never fetches the other names. They stay what the settings say.
      images: { ...options.configured.images, ...home.images, ...home.ownBrowser },
      ...(home.ownBrowser ? { ownBrowser: true as const } : {}),
      restore: home.restore,
      ...(home.runner ? { runner: home.runner } : {}),
    } satisfies z.infer<typeof FollowedReleaseSchema>,
  };
}

/** Check public availability independently of the publisher. */
async function requireImage(
  options: FollowerOptions,
  name: string,
  version: string,
  image: string,
) {
  const repository = `steerlabs/opensteer-home-${name}`;
  const [, wanted] = image.split("@");
  if (
    image !== `ghcr.io/${repository}:${version}@${wanted}` ||
    !/^sha256:[0-9a-f]{64}$/u.test(wanted!)
  )
    throw new Refusal(`Its ${name} image is not one of ours.`);
  const missing = () => new Refusal(`Its ${name} image is not there yet.`);
  const pull = `https://ghcr.io/token?scope=repository:${repository}:pull`;
  const { token } = z
    .object({ token: z.string() })
    .parse(JSON.parse(new TextDecoder().decode(await read(options, pull, 10_000))));
  await read(options, `https://ghcr.io/v2/${repository}/manifests/${wanted}`, 100_000, {
    accept: "application/vnd.oci.image.manifest.v1+json",
    authorization: `Bearer ${token}`,
  }).catch(() => {
    throw missing();
  });
}

async function read(
  options: FollowerOptions,
  url: string,
  limit: number,
  headers: Record<string, string> = {},
): Promise<Uint8Array> {
  const response = await (options.fetch ?? fetch)(url, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw new Error("Too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
