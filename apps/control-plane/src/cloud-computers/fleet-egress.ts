import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import type { CloudComputerId } from "@opensteer/control-plane-protocol";
import type { Kysely, Transaction } from "kysely";
import { z } from "zod";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  firstFleet,
  secondFleet,
  publicDeploymentPrefix,
  type BrowserFleet,
} from "./browser-fleet.js";
import type { CloudComputerSecretCipher } from "./secret-cipher.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;
const firstTable = "cloudComputerEgressEndpoints";
const credential = z
  .string()
  .regex(/\S/)
  .refine((value) => Buffer.byteLength(value) <= 255 && !/\p{Cc}/u.test(value));
const registration = z.strictObject({
  endpointId: z.uuid(),
  country: z.string().regex(/^[A-Z]{2}$/),
  username: credential.refine((value) => !value.includes(":")),
  password: credential,
  // The operator's word that the login never travels unencrypted. No other exit is accepted, and
  // the browser service is asked too, before a login leaves (`encryptedLogins`).
  requiresCleartextAuth: z.literal(false),
});
const invalid = () =>
  new ControlPlaneError("bad_request", "Invalid browser exit or restricted file");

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

/** An exit's file, and which browser service knows it: `"fleet":"s"` for the second. */
export function ofFleet(input: unknown): { fleet: BrowserFleet; registration: unknown } {
  const value = z.looseObject({ fleet: z.literal(secondFleet).optional() }).safeParse(input).data;
  if (!value) throw invalid();
  const { fleet = firstFleet, ...registration } = value;
  return { fleet, registration };
}

/** The exits browsers reach the web through. The browser service knows each address; the Account
 * holds the login, sealed, and which computer has it. Each service has a table of its own, for its
 * own people. */
export class FleetEgress {
  readonly #db: Db;
  readonly #cipher: CloudComputerSecretCipher;
  readonly #table: typeof firstTable;
  readonly #second: boolean;
  constructor(db: Db, cipher: CloudComputerSecretCipher, fleet: BrowserFleet = firstFleet) {
    this.#db = db;
    this.#cipher = cipher;
    this.#second = fleet === secondFleet;
    // The same columns (browser-fleet-migration.ts).
    this.#table = this.#second ? ("cloudBrowserSecondExits" as typeof firstTable) : firstTable;
  }

  /** Registers an exit, or puts a released one back with a new password. */
  async import(input: unknown) {
    const value = registration.safeParse(input).data;
    if (!value) throw invalid();
    const { endpointId, country, username, password } = value;
    const id = endpointId.toLowerCase();
    const credentials = {
      country,
      sealedUsername: this.#cipher.seal(`egress-user:${id}`, 1, username),
      sealedPassword: this.#cipher.seal(`egress:${id}`, 1, password),
      needsRotation: false,
    };
    return this.#db.transaction().execute(async (tx) => {
      const inserted = await tx
        .insertInto(this.#table)
        .values({ id, url: null, username: null, computerId: null, ...credentials })
        .onConflict((o) => o.column("id").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (inserted) return inserted;
      const row = await tx
        .selectFrom(this.#table)
        .select("sealedPassword")
        .where("id", "=", id)
        .where("url", "is", null)
        .where("computerId", "is", null)
        .where("needsRotation", "=", true)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row || this.#cipher.open(`egress:${id}`, 1, row.sealedPassword) === password)
        throw new ControlPlaneError("conflict", "This exit is in use or needs a new password");
      return tx
        .updateTable(this.#table)
        .set({ ...credentials, retired: false })
        .where("id", "=", id)
        .returning("id")
        .executeTakeFirstOrThrow();
    });
  }

  /** The computer's exit and its login. Opening the browser, or choosing this way out, takes a free
   * exit when the computer has none; `checkOnly` never does. */
  async login(tx: Tx, computerId: CloudComputerId, checkOnly = false) {
    if (!checkOnly && !(await this.#assigned(tx, computerId))) await this.#take(tx, computerId);
    const row = await tx
      .selectFrom(this.#table)
      .select(["id", "country", "sealedUsername", "sealedPassword"])
      .where("computerId", "=", computerId)
      .where("sealedUsername", "is not", null)
      .where("needsRotation", "=", false)
      .where("retired", "=", false)
      .forShare()
      .executeTakeFirst();
    if (!row?.country || !row.sealedUsername) return;
    return {
      country: row.country,
      login: {
        proxy: row.id,
        username: this.#cipher.open(`egress-user:${row.id}`, 1, row.sealedUsername),
        password: this.#cipher.open(`egress:${row.id}`, 1, row.sealedPassword),
      },
    };
  }

  /** Gives the computer this exit in place of any other. */
  async assign(computerId: CloudComputerId, exitId: string) {
    return this.#db.transaction().execute(async (tx) => {
      const computer = await tx
        .selectFrom("cloudComputers")
        .select("id")
        .where("id", "=", computerId)
        .where("accountId", "is not", null)
        .where("deletionRequestedAt", "is", null)
        .where((eb) =>
          this.#second
            ? eb.and([
                eb("browserOnly", "=", true),
                eb("deploymentId", "not like", publicDeploymentPrefix + "%"),
              ])
            : eb("tombstonedAt", "is", null),
        )
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!computer) throw new ControlPlaneError("not_found", "Cloud Computer was not found");
      // The one it has and the one it gets, in id order as every writer of two locks them.
      await tx
        .selectFrom(this.#table)
        .select("id")
        .where((eb) => eb.or([eb("computerId", "=", computerId), eb("id", "=", exitId)]))
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      // An exit somebody has used is given out again only with a new password.
      await tx
        .updateTable(this.#table)
        .set({ computerId: null, needsRotation: true })
        .where("computerId", "=", computerId)
        .where("id", "!=", exitId)
        .execute();
      const assigned = await tx
        .updateTable(this.#table)
        .set({ computerId })
        .where("id", "=", exitId)
        .where("sealedUsername", "is not", null)
        .where("needsRotation", "=", false)
        .where("retired", "=", false)
        .where((eb) => eb.or([eb("computerId", "is", null), eb("computerId", "=", computerId)]))
        .returning("id")
        .executeTakeFirst();
      if (!assigned) throw new ControlPlaneError("conflict", "This browser exit is not available");
      return { exitId: assigned.id };
    });
  }

  /** Takes a free exit out of use. */
  async remove(exitId: string) {
    const removed = await this.#db
      .updateTable(this.#table)
      .set({ needsRotation: true, retired: true })
      .where("id", "=", exitId)
      .where("sealedUsername", "is not", null)
      .where("computerId", "is", null)
      .where("retired", "=", false)
      .returning("id")
      .executeTakeFirst();
    if (!removed) throw new ControlPlaneError("conflict", "This browser exit is in use or removed");
  }

  /** For the operator: never a login. */
  list() {
    return this.#db
      .selectFrom(this.#table)
      .select(["id", "country", "computerId", "needsRotation"])
      .where("sealedUsername", "is not", null)
      .where("retired", "=", false)
      .orderBy("id")
      .execute();
  }

  async count(db: Db) {
    const { registered, free } = await db
      .selectFrom(this.#table)
      .select((eb) => [
        eb.fn.countAll<string>().as("registered"),
        eb.fn
          .countAll<string>()
          .filterWhere("computerId", "is", null)
          .filterWhere("needsRotation", "=", false)
          .as("free"),
      ])
      .where("sealedUsername", "is not", null)
      .where("retired", "=", false)
      .executeTakeFirstOrThrow();
    return { registered: Number(registered), free: Number(free) };
  }

  /** Which of these computers have an exit. */
  async assigned(computerIds: readonly CloudComputerId[]) {
    const rows = await this.#db
      .selectFrom(this.#table)
      .select("computerId")
      .where("computerId", "in", computerIds)
      .where("sealedUsername", "is not", null)
      .execute();
    return new Set(rows.map((row) => row.computerId));
  }

  /** Whether a browser of the computer could get out: by its exit, or by a free one that its first
   * opening would take. */
  async hasWayOut(tx: Tx, computerId: CloudComputerId) {
    const way = await tx
      .selectFrom(this.#table)
      .select("id")
      .where("sealedUsername", "is not", null)
      .where((eb) =>
        eb.or([
          eb("computerId", "=", computerId),
          eb.and([
            eb("computerId", "is", null),
            eb("needsRotation", "=", false),
            eb("retired", "=", false),
          ]),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    return way !== undefined;
  }

  #assigned(tx: Tx, computerId: CloudComputerId) {
    return tx
      .selectFrom(this.#table)
      .select("id")
      .where("computerId", "=", computerId)
      .where("sealedUsername", "is not", null)
      .executeTakeFirst();
  }

  async #take(tx: Tx, computerId: CloudComputerId) {
    // Two first opens of one computer take one exit between them.
    await tx
      .selectFrom("cloudComputers")
      .select("id")
      .where("id", "=", computerId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (await this.#assigned(tx, computerId)) return;
    const free = await tx
      .selectFrom(this.#table)
      .select("id")
      .where("computerId", "is", null)
      .where("sealedUsername", "is not", null)
      .where("needsRotation", "=", false)
      .where("retired", "=", false)
      .orderBy("id")
      .limit(1)
      .forNoKeyUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!free) return;
    await tx.updateTable(this.#table).set({ computerId }).where("id", "=", free.id).execute();
  }
}
