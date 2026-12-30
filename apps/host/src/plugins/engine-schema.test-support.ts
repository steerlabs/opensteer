import { createEngineTables } from "./engine-tables.js";

/** The engine's tables as `startEngine` creates them, optionally without its product tables. */
export const createEngineSchema = (url: string, product = true) =>
  createEngineTables(url, { product });
