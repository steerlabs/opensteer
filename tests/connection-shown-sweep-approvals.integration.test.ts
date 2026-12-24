import { connectionShownSweep } from "./connection-shown-sweep-cases.test-support.js";

/** What a connection is shown when what a grant names is not what the rule now lends. */
connectionShownSweep(["the plugin was removed and installed again", "the app's signer changed"]);
