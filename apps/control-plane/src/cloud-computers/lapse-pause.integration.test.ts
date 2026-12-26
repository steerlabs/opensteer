import { expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { billingLapseKeptMilliseconds, CloudComputerStore } from "./store.js";

integration("a lapse that is over, while lapses delete nothing", () => {
  const f = cloudComputerFixture({ snapshotCapacity: 20 });
  const { buy, database, stripe, subscriptions } = f;
  // As the service opens it.
  const { deletesLapsed: _, ...options } = f.cloudOptions;
  const cloud = new CloudComputerStore(database, options);
  const minute = 60_000;
  const later = (ms: number) => (f.now = new Date(+f.now + ms));
  /** One pass, and what its watch said of lapses. */
  const pass = async () => {
    const onFinding = vi.fn();
    await cloud.reconcileBilling(
      (error) => {
        throw error;
      },
      { onFinding, notReadyAfterMs: 90 * 24 * 60 * minute },
    );
    return onFinding.mock.calls
      .map(([finding]) => finding)
      .filter(({ event }) => event === "account.cloud_computer.deletion_due");
  };
  const row = (id: Awaited<ReturnType<typeof buy>>["id"]) =>
    database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  it("is reported each pass and deletes nothing, until it is paid or somebody deletes it", async () => {
    const [paysLater, deletes] = [await buy(), await buy()];
    for (const { order } of [paysLater, deletes])
      subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
    await pass();
    const lapsedAt = f.now;
    later(billingLapseKeptMilliseconds - minute);
    expect(await pass()).toEqual([]);
    for (const minutes of [0, 1]) {
      later(minute);
      const due = await pass();
      for (const { id } of [paysLater, deletes]) {
        // Suspended with the lapse and the date it had.
        expect(await row(id)).toMatchObject({
          state: "suspended",
          billingLapsedAt: lapsedAt,
          deletionRequestedAt: null,
        });
        expect(await cloud.show(id)).toMatchObject({
          lapseDeletesAt: new Date(+lapsedAt + billingLapseKeptMilliseconds).toISOString(),
        });
        expect(due).toContainEqual({
          event: "account.cloud_computer.deletion_due",
          computerId: id,
          minutes,
        });
      }
      expect(due).toHaveLength(2);
    }
    expect(stripe.cancel).not.toHaveBeenCalled();

    subscriptions.set(paysLater.order.subscription, paysLater.order.details);
    await cloud.mutate(deletes.id, "delete", deletes.account.id);
    expect(await pass()).toEqual([]);
    expect(await row(paysLater.id)).toMatchObject({ state: "active", billingLapsedAt: null });
    expect(await row(deletes.id)).toMatchObject({ state: "deleted" });
  });
});
