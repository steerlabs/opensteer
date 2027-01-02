import { expect, it } from "vitest";
import { BillingOfferSchema } from "./plans.js";

const plan = {
  product: "computer",
  id: "first",
  name: "First",
  priceId: "price_first",
  currency: "usd",
  amountMinor: 1_200,
  onSale: true,
  includes: { memoryGiB: 8, diskGb: 60, sandboxCpuSeconds: 7_200, aloneSeconds: 3_600 },
};
const other = { ...plan, id: "second", priceId: "price_second", onSale: false };
const browser = { ...other, product: "browser", id: "first", includes: { trafficGb: 5 } };
const offer = (...plans: object[]) => BillingOfferSchema.safeParse({ tax: false, plans });

it("reads plans, each month unless it says otherwise", () => {
  expect(offer(plan, other).data?.plans).toEqual([
    { ...plan, interval: "month" },
    { ...other, interval: "month" },
  ]);
});

it("lets both products use one id", () => {
  expect(offer(plan, browser).success).toBe(true);
});

it.each([
  ["no plan", []],
  ["one id twice", [plan, { ...other, id: "first" }]],
  ["one price twice", [plan, { ...browser, priceId: "price_first" }]],
  ["what the other product includes", [{ ...plan, includes: browser.includes }]],
  ["a computer that leaves something out", [{ ...plan, includes: { memoryGiB: 8, diskGb: 60 } }]],
  ["a size nobody makes", [{ ...plan, includes: { ...plan.includes, memoryGiB: 12 } }]],
  ["nothing to pay", [{ ...plan, amountMinor: 0 }]],
  ["nothing said of its sale", [{ ...plan, onSale: undefined }]],
])("refuses %s", (_name, plans) => {
  expect(offer(...plans).success).toBe(false);
});

it("wants to be told about tax", () => {
  expect(BillingOfferSchema.safeParse({ plans: [plan] }).success).toBe(false);
});

it.each([
  { diskGb: 49 },
  { diskGb: 2049 },
  { diskGb: 60.5 },
  { aloneSeconds: -1 },
  { aloneSeconds: 2_678_401 },
  { sandboxCpuSeconds: -1 },
  { sandboxCpuSeconds: 1_000_000_001 },
  { sandboxCpuSeconds: undefined },
  { aloneSeconds: undefined },
  { memoryGiB: undefined },
  { diskGb: undefined },
])("refuses an incomplete or invalid allowance %j", (values) => {
  expect(offer({ ...plan, includes: { ...plan.includes, ...values } }).success).toBe(false);
});
