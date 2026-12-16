import { connectionShownSweep } from "./connection-shown-sweep-cases.test-support.js";

/** What a connection is shown when the device a grant names is gone or another person’s. */
connectionShownSweep(["the device is removed", "the device belongs to someone else"]);
