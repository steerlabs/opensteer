import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  TelemetryInstallIdSchema,
  type TelemetryInstallId,
} from "@opensteer/control-plane-protocol/telemetry";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { isNodeError } from "@opensteer/shared/nodeError";
import { z } from "zod";
import type { ShutdownLog } from "../app/desktop-shutdown.js";

const TelemetryPreferenceFileSchema = z.strictObject({
  enabled: z.boolean(),
  installSeed: z.string().uuid(),
  noticeAcknowledged: z.boolean(),
  schemaVersion: z.literal(1),
});

/**
 * Tolerant reader schema so future releases adding fields (or older v1 files
 * with `firstLaunchSent`) never lose an existing opt-out on downgrade.
 */
const StoredTelemetryPreferenceSchema = z
  .object({
    enabled: z.boolean(),
    installSeed: z.string().uuid().optional(),
    noticeAcknowledged: z.boolean().optional(),
    firstLaunchSent: z.boolean().optional(),
    schemaVersion: z.number().int().positive(),
  })
  .passthrough();

export type TelemetryPreferenceRecord = z.infer<typeof TelemetryPreferenceFileSchema>;

export interface DesktopTelemetryPreferenceStore {
  read(): TelemetryPreferenceRecord;
  /** True when `telemetry.json` did not exist on disk when this launch loaded. */
  createdThisLaunch(): boolean;
  /**
   * Persists the initial record to disk if it has not been written yet so
   * `installSeed` remains stable even if the first telemetry flush fails.
   */
  ensurePersisted(): Promise<void>;
  /**
   * Serialized read-modify-write so concurrent state changes (e.g. toggling
   * opt-out vs. acknowledging setup notice) can never overwrite each other.
   */
  update(
    mutator: (current: TelemetryPreferenceRecord) => TelemetryPreferenceRecord,
  ): Promise<TelemetryPreferenceRecord>;
}

/**
 * Derives an irreversible anonymous install identifier from a locally generated
 * random UUIDv4. Never reads hardware IDs, accounts, browser profiles, or
 * third-party CLI configuration files.
 */
export function deriveTelemetryInstallId(installSeed: string): TelemetryInstallId {
  const digest = createHash("sha256")
    .update(`opensteer:desktop-telemetry:v1:${installSeed}`)
    .digest("hex")
    .slice(0, 32);
  return TelemetryInstallIdSchema.parse(digest);
}

export async function loadDesktopTelemetryStore(
  dataDirectory: string,
  log: ShutdownLog,
  options: { readonly defaultNoticeAcknowledged?: boolean } = {},
): Promise<DesktopTelemetryPreferenceStore> {
  const file = path.join(dataDirectory, "telemetry.json");
  const defaultNoticeAcknowledged = options.defaultNoticeAcknowledged ?? true;
  let created = false;
  let persisted = false;
  let current: TelemetryPreferenceRecord;

  try {
    const raw = await readFile(file, "utf8");
    const parsed = StoredTelemetryPreferenceSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      const hasInstallSeed = parsed.data.installSeed !== undefined;
      current = {
        schemaVersion: 1,
        enabled: parsed.data.enabled,
        installSeed: parsed.data.installSeed ?? randomUUID(),
        noticeAcknowledged:
          parsed.data.noticeAcknowledged ??
          (parsed.data.firstLaunchSent === true ? true : defaultNoticeAcknowledged),
      };
      // If an older or hand-edited file omitted installSeed, allow ensurePersisted()
      // to persist the generated seed once so installId stays stable across launches.
      persisted = hasInstallSeed;
    } else {
      // Fail closed on an invalid preference file so a corrupt file can never
      // silently re-enable telemetry for someone who opted out.
      log("desktop.telemetry.preference-disabled", { reason: "invalid" });
      current = {
        schemaVersion: 1,
        enabled: false,
        installSeed: randomUUID(),
        noticeAcknowledged: true,
      };
      persisted = true;
    }
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      created = true;
      persisted = false;
      current = {
        schemaVersion: 1,
        enabled: true,
        installSeed: randomUUID(),
        noticeAcknowledged: defaultNoticeAcknowledged,
      };
    } else {
      // Fail closed on corrupt JSON or unreadable file.
      log("desktop.telemetry.preference-disabled", {
        reason: error instanceof SyntaxError ? "corrupt" : "unreadable",
      });
      current = {
        schemaVersion: 1,
        enabled: false,
        installSeed: randomUUID(),
        noticeAcknowledged: true,
      };
      persisted = true;
    }
  }

  let writeChain = Promise.resolve();

  const serializeWrite = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(operation, operation);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const writeRecord = async (
    record: TelemetryPreferenceRecord,
  ): Promise<TelemetryPreferenceRecord> => {
    const validated = TelemetryPreferenceFileSchema.parse(record);
    await securePrivateDirectory(dataDirectory);
    await replacePrivateFileAtomically(file, `${JSON.stringify(validated)}\n`);
    current = validated;
    persisted = true;
    return validated;
  };

  return {
    read: () => current,
    createdThisLaunch: () => created,
    ensurePersisted: () =>
      serializeWrite(async () => {
        if (persisted) return;
        await writeRecord(current);
      }),
    update: (mutator) =>
      serializeWrite(async () => {
        const next = mutator(current);
        return writeRecord(next);
      }),
  };
}
