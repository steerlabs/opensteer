/**
 * Whether the phone offers a Cloud Computer at all: false until the Cloud Computer launches.
 *
 * App Review reads any way to start one outside the App Store (the checkout address, "set it up
 * on the website") as steering to an outside purchase (Guideline 3.1.1), and an entry that
 * leads to "not available yet" as a placeholder for a missing feature (Guideline 2.1). So while
 * this is false the phone never suggests, offers or links to one: not in Settings, a device's
 * page, Change main computer, the empty Welcome, or the asleep-Mac suggestion. A Home that
 * already runs on a Cloud Computer still shows and opens its own page.
 */
export const phoneOffersCloudComputer: boolean = false;
