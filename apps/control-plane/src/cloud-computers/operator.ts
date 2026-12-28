import { readFleetRegistration } from "./fleet-egress.js";
import { readFileSync } from "node:fs";
import { CloudComputerIdSchema } from "@opensteer/control-plane-protocol";
import { homeKeepsBrowsersHeader } from "@opensteer/control-plane-protocol/browser-exit";
import { DeploymentIdSchema } from "@opensteer/core";
import { z } from "zod";
import { ControlPlaneError } from "../server/errors.js";
import { billingErrorDetails } from "./billing-error.js";
import type { CloudComputerStore } from "./store.js";

const forTheirs = "--for-their-opensteer";
const beside = "--beside=";

export const cloudComputerOperatorUsage = `Usage: cloud-computer-operator-main.js <command>

  list | show <id>
  suspend <id> <reason> | unsuspend <id> | delete <id>
  reissue-bootstrap <id>
  egress-list | egress-import <restricted-json-file> | egress-remove <exit-id>
  egress-assign <computer-id> <exit-id>
    Changing the browser's proxy restarts it on the next open. Unsaved page changes can be lost.
  browser-take-over <computer-id> <browser-id> [key]
  browser-limit <computer-id> <1-8>
    How many cloud browsers the computer may have, each a profile of its own. Lowering it erases
    nothing: it only stops new ones. Raise it only where the Home keeps a list of them (${homeKeepsBrowsersHeader}):
    an earlier Home puts away the tabs of every browser but the main one.
  backup-list | backup-add <json-file> | backup-rotate <id> <json-file> | backup-remove <id>
  invitations | invite <account-id-or-email> | uninvite <account-id-or-email>
  give <account-id-or-email> | give <email> <the same email>
    Gives that person a Cloud Computer without payment. No Stripe call is ever made for it.
    To somebody who has never signed in, name their address twice: the computer is made now, and
    opens for whoever proves at their first sign-in, with Google or Apple, that it is theirs.
    Refused for somebody who already has an Opensteer, unless --for-their-opensteer is added: then
    the computer is offered to them to move it there.
    An Account may still hold entries from before one Opensteer for each person. They count, since
    nothing tells them from a Home on the person's own server. When the person has said that one is
    old, name it with --beside=<deployment-id>, once for each: it stays where it is and is not
    counted this time. Refused for one that ever kept a lease or has an address.
  take-back <computer-id>
    Ends a given one. It is turned off, kept 30 days, then deleted. Until then, give brings it back.
    One that Opensteer moved away from is off already, and its person can turn it on again. After
    this they can't.
  lease-show | lease-release <holder>
  home-releases
    The version every Cloud Computer is given, and each release of the public list this Account
    looked at, with the reason where it gives one to nobody.
  home-release-hold <x.y.z> <reason> | home-release-unhold <x.y.z>
    Keeps a release from every Home that does not run it yet; they are given the one before. A Home
    that already runs it stays on it. Ending the hold has the release looked at anew.
  checkout-list | billing-reconcile | claim-retry <computer-id>

browser-take-over gives a computer a browser that comes from another browser service, in place of its
own that nobody has opened yet. In this order:
  1. suspend <computer-id> <reason>
     This turns its Opensteer off. It can stay on while it has no exit and egress-list shows no
     free one: then nobody can open its browser. Give it the exit after step 4, and leave out 5.
  2. browser-take-over <computer-id> <browser-id>   writes nothing, answers a "key"
  3. close the browser on the service it comes from, then restore its disk on this one, with that
     "key" in browser.json in place of the one in it. A wrong key is taken there without a word, and
     then nothing opens the browser.
  4. browser-take-over <computer-id> <browser-id> <key>   with the key now in browser.json, makes the
     browser the computer's
  5. unsuspend <computer-id>

Input files (keep mode 0600, delete temp files afterwards):
  egress-import JSON, a browser exit the browser service already knows by this id:
    {"endpointId":"<uuid>","country":"US","username":"...","password":"...","requiresCleartextAuth":false}
    A released exit is imported again with a new password.
  backup-add JSON (region optional): {"endpoint":"https://...","bucket":"...","prefix":"...","accessKeyId":"...","secretAccessKey":"...","region":"us-east-1"}
  backup-rotate JSON:   {"prefix":"...","accessKeyId":"...","secretAccessKey":"..."}`;

export async function runCloudComputerOperator(
  store: CloudComputerStore,
  [action, subject, ...args]: readonly string[],
): Promise<unknown> {
  let result: unknown;
  if (action === "list" && !subject) result = await store.operatorList();
  else if (action === "egress-import" && subject && !args.length)
    result = await store.fleetEgress.import(readFleetRegistration(subject));
  else if (action === "egress-list" && !subject) result = await store.fleetEgress.list();
  else if (action === "invitations" && !subject) result = await store.invitations.list();
  else if (action === "invite" && subject && !args.length)
    result = await store.invitations.invite(subject);
  else if (action === "uninvite" && subject && !args.length)
    result = await store.invitations.uninvite(subject);
  else if (action === "give" && subject) {
    const old = args.filter((arg) => arg.startsWith(beside));
    const [again, ...more] = args.filter((arg) => arg !== forTheirs && !arg.startsWith(beside));
    // An old entry is named only to move a living Opensteer past it. A mistyped option is no address.
    if (more.length || again?.startsWith("--") || (old.length && !args.includes(forTheirs)))
      throw new ControlPlaneError("bad_request", cloudComputerOperatorUsage);
    result = await store.give(subject, {
      again,
      forTheirOpensteer: args.includes(forTheirs),
      beside: old.map((arg) => DeploymentIdSchema.parse(arg.slice(beside.length))),
    });
  } else if (action === "backup-list" && !subject) result = await store.listBackupTargets();
  else if (action === "lease-show" && !subject) result = await store.provisionerLease();
  else if (action === "lease-release" && subject && args.length === 0) {
    await store.releaseProvisionerLease(z.uuid().parse(subject));
    result = { released: true };
  } else if (action === "home-releases" && !subject) result = await store.operatorHomeReleases();
  else if (action === "home-release-hold" && subject) {
    const why = args.join(" ").trim().slice(0, 1000);
    if (!why) throw new ControlPlaneError("bad_request", cloudComputerOperatorUsage);
    result = await store.holdHomeRelease(subject, why);
  } else if (action === "home-release-unhold" && subject && args.length === 0)
    result = await store.endHomeReleaseHold(subject);
  else if (action === "checkout-list" && !subject) result = await store.unresolvedCheckouts();
  else if (action === "billing-reconcile" && !subject) {
    const errors: ReturnType<typeof billingErrorDetails>[] = [];
    const ran = await store.reconcileBilling((error) => errors.push(billingErrorDetails(error)));
    result = { ran, errors };
  } else if (action === "backup-add" && subject && args.length === 0)
    result = { id: await store.addBackupTarget(JSON.parse(readFileSync(subject, "utf8"))) };
  else if (action === "backup-rotate" && subject && args.length === 1) {
    await store.rotateBackupTarget(
      z.uuid().parse(subject),
      JSON.parse(readFileSync(args[0]!, "utf8")),
    );
    result = { rotated: true };
  } else if (action === "backup-remove" && subject && args.length === 0) {
    await store.removeBackupTarget(z.uuid().parse(subject));
    result = { removed: true };
  } else if (action === "egress-remove" && args.length === 0) {
    await store.fleetEgress.remove(z.uuid().parse(subject));
    result = { removed: true };
  } else {
    if (!subject) throw new ControlPlaneError("bad_request", cloudComputerOperatorUsage);
    const id = CloudComputerIdSchema.parse(subject);
    if (action === "show" && args.length === 0) result = await store.operatorShow(id);
    else if (action === "take-back" && args.length === 0) result = await store.takeBack(id);
    else if (action === "egress-assign" && args.length === 1)
      result = await store.fleetEgress.assign(id, z.uuid().parse(args[0]));
    else if (action === "browser-take-over" && (args.length === 1 || args.length === 2)) {
      const [browser, key] = args;
      result = await store.browsers.takeOver(id, z.uuid().parse(browser).toLowerCase(), key);
    } else if (action === "browser-limit" && args.length === 1) {
      result = await store.browsers.setLimit(
        id,
        z.coerce.number().int().min(1).max(8).parse(args[0]),
      );
    } else if (action === "claim-retry" && args.length === 0) {
      await store.retryClaim(id);
      result = { queued: true };
    } else if (action === "delete" && args.length === 0) result = await store.mutate(id, "delete");
    else if (action === "suspend" && args.length > 0)
      result = await store.mutate(
        id,
        "operator-suspend",
        undefined,
        args.join(" ").trim().slice(0, 1000),
      );
    else if (action === "unsuspend" && args.length === 0)
      result = await store.mutate(id, "operator-unsuspend");
    else if (action === "reissue-bootstrap" && args.length === 0)
      result = await store.mutate(id, "reissue");
    else throw new ControlPlaneError("bad_request", cloudComputerOperatorUsage);
  }
  return result;
}
