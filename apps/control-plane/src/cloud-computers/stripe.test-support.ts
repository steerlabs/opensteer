import { vi } from "vitest";
import type { StripeBilling, StripeInvoice, StripeSubscription } from "./stripe.js";

/** Stripe keeps old invoices available even when a newer one becomes latest. */
export class TestSubscriptions extends Map<string, StripeSubscription> {
  readonly invoices = new Map<string, { subscription: string; invoice: StripeInvoice }>();
  override set(id: string, value: StripeSubscription) {
    const invoice = value.latest_invoice;
    if (invoice?.id) this.invoices.set(invoice.id, { subscription: id, invoice });
    return super.set(id, value);
  }
  override clear() {
    this.invoices.clear();
    super.clear();
  }
  billing() {
    const invoice = vi.fn<StripeBilling["invoice"]>(async (id) => {
      const current = this.invoices.get(id);
      if (!current) throw new Error(`Unexpected invoice ${id}`);
      return current.invoice;
    });
    const voidInvoice = vi.fn<StripeBilling["voidInvoice"]>(async (id) => {
      const current = this.invoices.get(id);
      if (!current) throw new Error(`Unexpected void ${id}`);
      if (current.invoice.status === "paid") return current.invoice;
      current.invoice = { ...current.invoice, status: "void" };
      const sub = this.get(current.subscription)!;
      if (sub.latest_invoice?.id === id)
        this.set(sub.id, { ...sub, latest_invoice: current.invoice });
      return "void" as const;
    });
    const voidOpenInvoices = vi.fn<StripeBilling["voidOpenInvoices"]>(async (id, first) => {
      const paid: StripeInvoice[] = [];
      let recent = false;
      for (const [key, current] of this.invoices) {
        if (current.subscription !== id) continue;
        if (key === first) recent = true;
        if (
          recent &&
          current.invoice.status === "paid" &&
          current.invoice.billing_reason === "subscription_cycle"
        )
          paid.push(current.invoice);
        if (current.invoice.status !== "open" && current.invoice.status !== "uncollectible")
          continue;
        const result = await voidInvoice(key);
        if (result !== "void") paid.push(result);
      }
      return paid;
    });
    const cancelAtPeriodEnd = vi.fn<StripeBilling["cancelAtPeriodEnd"]>(async (id) => {
      this.set(id, { ...this.get(id)!, cancel_at_period_end: true });
    });
    return { invoice, voidInvoice, voidOpenInvoices, cancelAtPeriodEnd };
  }
}
