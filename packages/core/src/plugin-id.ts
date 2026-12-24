import { z } from "zod";

/** One installed plugin, whatever backs it: its tools, its page and its server share this ID. */
export const PluginIdSchema = z.string().min(1).max(200);

/** One icon a plugin declares. Clients keep what they read for a ref: it names one image for good. */
export const PluginIconRefSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
