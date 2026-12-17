import { z } from "zod";

/**
 * Where deleting a Cloud Computer has got to. Only ever part of a response the apps parse, so it
 * tolerates fields a newer Account adds.
 */
export const CloudComputerDeletionSchema = z.object({
  requestedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  computerDestroyedAt: z.iso.datetime().nullable(),
  backupsUnreadableAt: z.iso.datetime().nullable(),
  storedBackupDataRemovedAt: z.iso.datetime().nullable(),
});

export type CloudComputerDeletion = z.infer<typeof CloudComputerDeletionSchema>;
