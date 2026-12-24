import { AccessChangeSchema } from "@opensteer/protocol";
import type { PrivateFilesystem } from "@opensteer/client/connections";
import { z } from "zod";

const ProgressSchema = z.strictObject({
  name: z.string().max(160),
  /** What the person chose, saved before the phone joins so a restriction is never lost. */
  rules: z.array(AccessChangeSchema).max(100),
  /** The device the Home enrolled, once it has. */
  runnerId: z.string().min(1).max(255).nullable(),
  deferred: z.boolean(),
});
const SetupFileSchema = z.strictObject({
  schemaVersion: z.literal(2),
  deployments: z.record(z.string().min(1).max(255), ProgressSchema),
});

export type PhoneSetupProgress = z.infer<typeof ProgressSchema>;
export type PhoneSetups = Readonly<Record<string, PhoneSetupProgress>>;

export interface PhoneSetupFile {
  read(): Promise<PhoneSetups>;
  write(deployments: PhoneSetups): Promise<void>;
}

export function createPhoneSetupFile(options: {
  readonly filePath: string;
  readonly privateFiles: PrivateFilesystem;
}): PhoneSetupFile {
  return {
    async read() {
      const stored = await options.privateFiles.readFile(options.filePath, 64 * 1_024);
      if (stored === null) return {};
      try {
        const parsed = SetupFileSchema.safeParse(
          JSON.parse(new TextDecoder().decode(stored)) as unknown,
        );
        return parsed.success ? parsed.data.deployments : {};
      } catch {
        return {};
      }
    },
    async write(deployments) {
      await options.privateFiles.writeFileAtomic(
        options.filePath,
        JSON.stringify(SetupFileSchema.parse({ schemaVersion: 2, deployments })),
      );
    },
  };
}
