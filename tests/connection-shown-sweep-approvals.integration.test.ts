import { connectionShownSweep } from "./connection-shown-sweep-cases.test-support.js";

/** What a connection is shown when the approval a grant names is not the one the rule lends. */
connectionShownSweep([
  "the approval was revoked and made again as a new row",
  "the app's signer changed",
  "the grant names the app on another device",
]);
