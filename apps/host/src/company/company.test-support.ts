import { OpensteerError } from "@opensteer/core";
import { companyOf } from "@opensteer/database";
import type { HostServerDependencies } from "../server.js";

/** The database of a Home without a company, which nothing holds unless its `mainComputer` does. */
export const unheldHome = (mainComputer: () => object | undefined = () => undefined) => {
  const row = () => ({
    managed: null,
    heldBecause: null,
    freshUntil: null,
    ...mainComputer(),
  });
  const query = {
    leftJoin: () => query,
    select: () => query,
    executeTakeFirstOrThrow: async () => row(),
  };
  const executor = { adapter: {} };
  const home = { getExecutor: () => executor, selectFrom: () => query };
  companyOf(home as never).set(null);
  return home;
};

/** What a server without a company has: no state, an open gate, and commands that say so. */
export const noCompany: NonNullable<HostServerDependencies["company"]> = {
  state: () => null,
  answer: async () => ({ company: null, joining: null, finishOn: null }),
  closed: false,
  refusal: () => new OpensteerError({ code: "conflict", message: "No company" }),
  onGateClosed: () => () => undefined,
  command: async () => {
    throw new OpensteerError({
      code: "conflict",
      message: "This Opensteer doesn't belong to a company.",
    });
  },
  returned: async () => ({ joined: false, title: "Not joined", detail: "No company" }),
};
