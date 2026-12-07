import type { PrivateFilesystem } from "@opensteer/client/connections";
import { AccountSignInProviderSchema, type AccountSignInProvider } from "@opensteer/core";
import { z } from "zod";

const maxSignInHintFileBytes = 1_024;

const SignInHintFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  provider: AccountSignInProviderSchema.nullable(),
});

/**
 * Last sign-in provider hinted by a QR link from the person's Mac, remembered
 * across launches. Advice only — never treated as identity or a restriction.
 */
export interface SignInHintFile {
  read(): Promise<AccountSignInProvider | null>;
  write(provider: AccountSignInProvider | null): Promise<void>;
}

export function createSignInHintFile(options: {
  readonly filePath: string;
  readonly privateFiles: PrivateFilesystem;
}): SignInHintFile {
  return {
    async read(): Promise<AccountSignInProvider | null> {
      try {
        const stored = await options.privateFiles.readFile(
          options.filePath,
          maxSignInHintFileBytes,
        );
        if (stored === null) return null;
        const parsed = SignInHintFileSchema.safeParse(
          JSON.parse(new TextDecoder().decode(stored)) as unknown,
        );
        return parsed.success ? parsed.data.provider : null;
      } catch {
        // An unreadable preference must never prevent the app opening.
        return null;
      }
    },

    async write(provider): Promise<void> {
      await options.privateFiles.writeFileAtomic(
        options.filePath,
        JSON.stringify(SignInHintFileSchema.parse({ provider, schemaVersion: 1 })),
      );
    },
  };
}
