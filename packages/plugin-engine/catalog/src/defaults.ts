/**
 * The plugins every new Home has, exactly as this build carries them: each one's catalog entry and
 * document, from `plugins/defaults.lock.json` (`pnpm plugins:lock` writes it). A new Home and the
 * move to one plugin system need no network to make them real plugins.
 */
import { z } from "zod";
import lock from "../../../../plugins/defaults.lock.json" with { type: "json" };
import {
  CatalogAppDocumentSchema,
  CatalogAppSchema,
  CatalogIndexSchema,
  CatalogLocalDocumentSchema,
  CatalogLocalSchema,
} from "./feed.ts";

/** `fixture`: its app was never built, so it cannot run and no release may carry it. */
const fixture = z.literal(true).optional();
const DefaultPluginSchema = z.union([
  z.strictObject({
    entry: CatalogLocalSchema.omit({ source: true }),
    document: CatalogLocalDocumentSchema,
    fixture,
  }),
  z.strictObject({
    entry: CatalogAppSchema.omit({ source: true }),
    document: CatalogAppDocumentSchema,
    fixture,
  }),
]);
export type DefaultPlugin = z.infer<typeof DefaultPluginSchema>;
export const DefaultPluginLockSchema = z.strictObject({
  /** When these plugins were locked, on the catalog's own scale: an older index is out of date. */
  epoch: CatalogIndexSchema.shape.epoch,
  plugins: z.array(DefaultPluginSchema),
});

const carried = DefaultPluginLockSchema.parse(lock);
export const defaultPlugins: readonly DefaultPlugin[] = carried.plugins;
export const defaultPluginsEpoch = carried.epoch;
