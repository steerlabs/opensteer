import {
  accountCloudComputersPath,
  CloudComputerListResponseSchema,
  cloudComputerOfferPath,
} from "@opensteer/control-plane-protocol";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerCloudComputerRoutes } from "./routes.js";
import type { CloudComputerStore } from "./store.js";

const plan = { name: "Cloud Computer", currency: "usd", amountMinor: 2900, interval: "month" };
const website = new URL("https://opensteer.com");
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve(offer: typeof plan | null) {
  const app = Fastify();
  registerCloudComputerRoutes(app, {
    store: { offer } as unknown as CloudComputerStore,
    authenticator: {
      authenticate: async () => {
        throw new Error("The public offer never authenticates anyone");
      },
    },
    verifyProvisioner: async () => undefined,
    stripeWebhookSecret: "whsec_test",
    websiteOrigin: website,
  });
  await app.ready();
  close = () => app.close();
  return app;
}

describe("the public Cloud Computer offer", () => {
  it("answers the account service's own plan, the same for everyone, cacheable", async () => {
    const app = await serve(plan);
    const response = await app.inject({
      method: "GET",
      url: cloudComputerOfferPath,
      // A cookie changes nothing: nothing here reads who is asking.
      headers: { origin: website.origin, cookie: "session=whoever" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ plan });
    expect(response.headers["cache-control"]).toBe("public, max-age=300");
    expect(response.headers["vary"]).toBe("Origin");
    expect(response.headers["access-control-allow-origin"]).toBe(website.origin);
    expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("lets no other website's page read it", async () => {
    const app = await serve(plan);
    const response = await app.inject({
      method: "GET",
      url: cloudComputerOfferPath,
      headers: { origin: "https://elsewhere.example" },
    });
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("says no plan while checkout isn't ready", async () => {
    const app = await serve(null);
    const response = await app.inject({ method: "GET", url: cloudComputerOfferPath });
    expect(response.json()).toEqual({ plan: null });
  });
});

describe("the signed-in Cloud Computer list", () => {
  async function serveList(offer: typeof plan | null, purchased = plan) {
    const app = Fastify();
    registerCloudComputerRoutes(app, {
      store: {
        offer,
        offerFor: async () => offer,
        planFor: async () => purchased,
        listForAccount: async () => [],
      } as unknown as CloudComputerStore,
      authenticator: { authenticate: async () => ({ accountId: "acct_1" }) as never },
      verifyProvisioner: async () => undefined,
      stripeWebhookSecret: "whsec_test",
      websiteOrigin: website,
    });
    await app.ready();
    close = () => app.close();
    return app;
  }

  it("answers what checkout sells now beside the plan, and null until it is confirmed", async () => {
    const selling = await serveList(plan);
    const sold = await selling.inject({ method: "GET", url: accountCloudComputersPath });
    expect(sold.json()).toEqual({ computers: [], plan, offer: plan });
    await close?.();
    close = undefined;

    const closed = await serveList(null);
    const notSold = await closed.inject({ method: "GET", url: accountCloudComputersPath });
    expect(notSold.json()).toEqual({ computers: [], plan, offer: null });
  });

  it("keeps the owner’s price separate from the public offer", async () => {
    const purchased = { ...plan, amountMinor: 1200 };
    const app = await serveList(plan, purchased);
    const response = await app.inject({ method: "GET", url: accountCloudComputersPath });
    expect(response.json()).toEqual({ computers: [], plan: purchased, offer: plan });
  });

  it("still reads an older answer with no offer in it", () => {
    expect(CloudComputerListResponseSchema.parse({ computers: [], plan }).offer).toBeUndefined();
  });

  it("answers local-only Stable 0.1.808 Cloud Computer list and offer routes in 0.1.808 shapes", async () => {
    // Exact desktop-v0.1.808 wire shapes for accounts with no Cloud Computer (empty list + offer).
    const stable01808PlanSchema = z.strictObject({
      name: z.string().trim().min(1).max(120),
      currency: z.string().regex(/^[a-z]{3}$/u),
      amountMinor: z.number().int().positive(),
      interval: z.enum(["day", "week", "month", "year"]).optional(),
    });
    const stable01808EmptyListResponseSchema = z.strictObject({
      computers: z.tuple([]),
      plan: stable01808PlanSchema,
      offer: stable01808PlanSchema.nullable().optional(),
    });
    const stable01808OfferResponseSchema = z.strictObject({
      plan: stable01808PlanSchema.nullable(),
    });

    for (const offer of [plan, null] as const) {
      const app = await serveList(offer);
      const listResponse = await app.inject({ method: "GET", url: accountCloudComputersPath });
      expect(listResponse.statusCode).toBe(200);
      expect(stable01808EmptyListResponseSchema.parse(listResponse.json())).toEqual({
        computers: [],
        plan,
        offer,
      });

      const offerResponse = await app.inject({ method: "GET", url: cloudComputerOfferPath });
      expect(offerResponse.statusCode).toBe(200);
      expect(stable01808OfferResponseSchema.parse(offerResponse.json())).toEqual({ plan: offer });

      await close?.();
      close = undefined;
    }
  });
});
