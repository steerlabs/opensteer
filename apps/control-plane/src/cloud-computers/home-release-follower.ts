import type { Kysely } from "kysely";
import { z } from "zod";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { requireReleaseProof } from "./home-release-proof.js";
import {
  currentHomeRelease,
  newerVersion,
  RestoreReadSchema,
  type HomeRelease,
  type RestoreRead,
} from "./home-releases.js";

const releases = "https://github.com/steerlabs/opensteer/releases";
const digest = z.string().regex(/^[0-9a-f]{64}$/u);

/** What the release's own list says of the Home. The other parts of it are the apps'. */
const releaseListSchema = z.object({
  channel: z.literal("beta"),
  version: z.string(),
  sourceSha: z.string().regex(/^[0-9a-f]{40}$/u),
  assets: z.object({ "opensteer-home.sh": digest }),
  home: z.object({
    images: z.strictObject({
      host: z.string(),
      gateway: z.string(),
      "channel-runtime": z.string(),
    }),
    restore: RestoreReadSchema,
  }),
});

/** Why a release is given to nobody. The operator reads it. */
class Refusal extends Error {}

export interface FollowerOptions {
  readonly database: Kysely<ControlPlaneDatabaseSchema>;
  readonly configured: HomeRelease;
  readonly restoreRead: RestoreRead;
  readonly now?: () => Date;
  readonly fetch?: typeof fetch;
  readonly requireProof?: typeof requireReleaseProof;
}

/**
 * Looks for a newer Beta on the public list and, when everything about it holds, names it as the
 * one every Cloud Computer is given. Returns what is news, or undefined.
 * Whatever fails leaves the last good release named and says why; the next look tries again.
 */
export async function followHomeReleases(options: FollowerOptions) {
  const { database, configured } = options;
  const now = options.now?.() ?? new Date();
  const version = newest(await read(options, `${releases}.atom`, 1_000_000));
  const current = await currentHomeRelease(database, configured);
  if (!version || !newerVersion(version, current.version)) return undefined;
  const known = await database
    .selectFrom("homeReleases")
    .select(["state", "why"])
    .where("version", "=", version)
    .executeTakeFirst();
  if (known?.state === "held") return undefined;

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
      state: "refused" as const,
      why:
        error instanceof Refusal
          ? error.message
          : "It could not be read. The next look tries again.",
      namedAt: null,
    }),
  );
  await database
    .insertInto("homeReleases")
    .values({ version, lookedAt: now, ...outcome })
    // An operator may have held it meanwhile.
    .onConflict((conflict) =>
      conflict
        .column("version")
        .doUpdateSet({ lookedAt: now, ...outcome })
        .where("homeReleases.state", "!=", "held"),
    )
    .execute();
  if (known?.state === "refused" && known.why === outcome.why) return undefined;
  return { version, state: outcome.state, why: outcome.why };
}

function newest(atom: Uint8Array): string | undefined {
  const tags = new TextDecoder()
    .decode(atom)
    .matchAll(/\/releases\/tag\/v(\d+\.\d+\.\d+)-insider"/gu);
  return [...tags]
    .map(([, version]) => version!)
    .reduce<string | undefined>(
      (best, version) => (best === undefined || newerVersion(version, best) ? version : best),
      undefined,
    );
}

async function check(options: FollowerOptions, version: string) {
  const files = `${releases}/download/v${version}-insider`;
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
  const { database, postgres } = options.restoreRead;
  if (home.restore.database.slice(0, 4) > database.slice(0, 4))
    throw new Refusal(
      `Its database stands at ${home.restore.database}, and the restore was read through ${database}.`,
    );
  if (home.restore.postgres !== postgres)
    throw new Refusal("It brings a PostgreSQL the restore was not read with.");
  for (const [name, image] of Object.entries(home.images))
    await requireImage(options, name, version, image);
  return {
    sourceSha,
    release: {
      version,
      installerUrl: `${files}/opensteer-home.sh`,
      installerSha256: assets["opensteer-home.sh"],
      // A Cloud Computer never fetches the other names. They stay what the settings say.
      images: { ...options.configured.images, ...home.images },
    } satisfies HomeRelease,
  };
}

/** The release is published before its images. Until they are there, nobody is given it. */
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
