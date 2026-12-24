/** The catalog's signature: its key, and signing a finished snapshot's index with it. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { catalogSignaturePath } from "@opensteer/plugin-engine-catalog/feed";
import { createPrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { signatureProblem } from "./core.ts";
import { readSnapshot, separatePlaces, writeFileAtomic } from "./disk.ts";

const repository = resolve(import.meta.dirname, "../..");
const pinnedKeys = join(repository, "plugins/catalog-keys.json");

/** A key's public half as the Host pins it: the raw 32 bytes in base64url. */
export const publicKeyOf = (privateKey: string): string =>
  createPublicKey(createPrivateKey(privateKey)).export({ format: "jwk" }).x!;

export async function makeCatalogKey(out: string, log: (line: string) => void = console.log) {
  const { out: file } = await separatePlaces({ out }, repository);
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  // Nothing can make this one again: it is on disk before any Host pins it, and never written over.
  if (!(await createPrivateFileAtomically(file, pem, { secureDirectory: false })))
    throw new Error(`${file} already exists`);
  const keys = JSON.parse(await readFile(pinnedKeys, "utf8")) as string[];
  await writeFile(pinnedKeys, `${JSON.stringify([...keys, publicKeyOf(pem)], null, 2)}\n`);
  log(`Private key written to ${file}. Commit plugins/catalog-keys.json, and release the Host.`);
}

/** Sign a checked snapshot's index beside it; `keys` are the pinned ones unless a test names its own. */
export async function signSnapshot(dir: string, keyFile: string, keys?: readonly string[]) {
  const { dir: snapshot } = await separatePlaces({ dir }, repository);
  const { indexBytes, index } = await readSnapshot(snapshot);
  const signature = Buffer.from(
    `${sign(null, indexBytes, createPrivateKey(await readFile(keyFile, "utf8"))).toString("base64")}\n`,
  );
  const problem = signatureProblem(indexBytes, signature, keys);
  if (problem !== undefined)
    throw new Error(`${keyFile} is not a key plugins/catalog-keys.json pins`);
  await writeFileAtomic(join(snapshot, catalogSignaturePath), signature);
  return { snapshot, epoch: index.epoch };
}
