import { z } from "zod";

/** One installed plugin, whatever backs it: its tools, its page and its server share this ID. */
export const PluginIdSchema = z.string().min(1).max(200);
