import { randomUUID, X509Certificate } from "node:crypto";
import { mkdtemp, rename, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IncludedGrant, includedAiModel, includedAiProvider } from "@opensteer/core";

export function assertIncludedChoice(
  included: boolean | undefined,
  selection: {
    providerId: string;
    modelId: string;
    nativeModelId?: string | undefined;
  },
) {
  if (
    !!included !== (selection.providerId === includedAiProvider) ||
    (included &&
      (selection.modelId !== includedAiModel ||
        (selection.nativeModelId ?? selection.modelId) !== includedAiModel))
  )
    throw new Error("Included AI only runs Haiku 5.5 on its own account.");
}

export function includedError(message: string) {
  return message === "INCLUDED_AI_LIMIT" || message === "INCLUDED_AI_ENDED"
    ? message
    : "Included AI could not finish this task. Sign in with your plan or add an API key in Settings → AI.";
}

// Only the runner keeps this map. A new process waits for the Home to deliver
// another grant. Never fall back to the person's persistent or ambient Pi home.
const homes = new Map<string, { home: string; expires: number }>();

export function includedEnvironment(profile: string) {
  const entry = homes.get(profile);
  if (!entry || entry.expires <= Date.now())
    throw new Error("Waiting for included AI on this computer.");
  const { home } = entry;
  return { PI_CODING_AGENT_DIR: home, NODE_EXTRA_CA_CERTS: join(home, "relay.pem") };
}

export async function storeIncluded(profile: string, input: string) {
  let grant;
  try {
    grant = IncludedGrant.parse(JSON.parse(input));
    // Node extends default trust process-wide. Accept only the relay's self-signed
    // leaf, with one IP and no common name that could serve as a DNS fallback.
    const leaf = new X509Certificate(grant.ca);
    if (
      leaf.ca ||
      leaf.subjectAltName !== `IP Address:${new URL(grant.origin).hostname}` ||
      leaf.toLegacyObject().subject?.CN !== undefined ||
      leaf.issuer !== leaf.subject ||
      !leaf.verify(leaf.publicKey)
    )
      throw new Error("Invalid relay certificate.");
  } catch {
    throw new Error("Invalid included AI lease.");
  }
  if (process.platform !== "linux" || (await statfs("/dev/shm")).type !== 0x01021994)
    throw new Error("Included AI needs a private memory filesystem.");
  const expires = Number(grant.token.split(".")[3]) * 1000;
  if (expires <= Date.now()) throw new Error("Waiting for a new included AI lease.");
  const home = homes.get(profile)?.home ?? (await mkdtemp("/dev/shm/opensteer-pi-"));
  const put = async (file: string, value: string) => {
    const temp = join(home, randomUUID());
    await writeFile(temp, value, { mode: 0o600, flag: "wx" });
    await rename(temp, join(home, file));
  };
  await put("relay.pem", grant.ca);
  await put(
    "models.json",
    JSON.stringify({
      providers: {
        anthropic: {
          api: "anthropic-messages",
          baseUrl: grant.origin,
          apiKey: "included-needs-a-lease",
          models: [
            {
              id: grant.model,
              name: grant.name,
              input: ["text"],
              reasoning: false,
              contextWindow: 1_000_000,
              maxTokens: 32_000,
              compat: { supportsMessageThreads: false, supportsLongCacheRetention: false },
            },
          ],
        },
      },
    }),
  );
  await put("auth.json", JSON.stringify({ anthropic: { type: "api_key", key: grant.token } }));
  homes.set(profile, { home, expires });
}
