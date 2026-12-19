import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { validateEgressCredential } from "./egress-validation.js";
import type { CloudComputerSecretCipher } from "./secret-cipher.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
const registration = z.strictObject({
  endpointId: z.uuid(),
  country: z.string().regex(/^[A-Z]{2}$/),
  username: z.string(),
  password: z.string(),
  // Registry evidence supplied by the operator until the controller reports it.
  requiresCleartextAuth: z.boolean(),
});
const invalid = () =>
  new ControlPlaneError("bad_request", "Invalid fleet endpoint or restricted file");
export function readFleetRegistration(path: string): unknown {
  try {
    const fd = openSync(path, constants.O_RDONLY | noFollowFlag() | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 8192
      )
        throw invalid();
      return JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalid();
  }
}

export class FleetEgress {
  readonly #db: Db;
  readonly #cipher: CloudComputerSecretCipher;
  constructor(db: Db, cipher: CloudComputerSecretCipher) {
    this.#db = db;
    this.#cipher = cipher;
  }
  async import(input: unknown) {
    const value = registration.safeParse(input).data;
    if (!value) throw invalid();
    const { endpointId, country, username, password, requiresCleartextAuth } = value;
    const id = endpointId.toLowerCase();
    for (const kind of ["username", "password"] as const) {
      if (
        !value[kind].trim() ||
        Buffer.byteLength(value[kind]) > 255 ||
        !validateEgressCredential(value[kind], kind).ok
      )
        throw invalid();
    }
    const credentials = {
      country,
      requiresCleartextAuth,
      sealedUsername: this.#cipher.seal(`egress-user:${id}`, 1, username),
      sealedPassword: this.#cipher.seal(`egress:${id}`, 1, password),
      needsRotation: false,
    };
    return this.#db.transaction().execute(async (tx) => {
      const table = "cloudComputerEgressEndpoints";
      const inserted = await tx
        .insertInto(table)
        .values({ id, url: null, username: null, computerId: null, ...credentials })
        .onConflict((o) => o.column("id").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (inserted) return inserted;
      const row = await tx
        .selectFrom(table)
        .select("sealedPassword")
        .where("id", "=", id)
        .where("url", "is", null)
        .where("computerId", "is", null)
        .where("needsRotation", "=", true)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row || this.#cipher.open(`egress:${id}`, 1, row.sealedPassword) === password)
        throw new ControlPlaneError(
          "conflict",
          "The fleet registration is in use or needs a new password",
        );
      return tx
        .updateTable(table)
        .set({ ...credentials, retired: false })
        .where("id", "=", id)
        .returning("id")
        .executeTakeFirstOrThrow();
    });
  }
}
