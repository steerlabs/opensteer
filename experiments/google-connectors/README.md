# Google connectors

| Track | Google Cloud project       | Connectors                                                                      |
| ----- | -------------------------- | ------------------------------------------------------------------------------- |
| 2A    | `opensteer-apps-prod`      | Drive Picker, Gmail Send, Docs, Sheets, Slides, Tasks, Contacts and Chat spaces |
| 2B    | `opensteer-apps-prod`      | Photos Picker, Search Console, Analytics and BigQuery                           |
| 3     | `opensteer-workspace-prod` | Gmail mailbox, Drive read, Drive read and write, and Chat history               |

Track 3 needs Google's restricted scope verification and a CASA assessment before it is published.
Limit BigQuery IAM to query jobs and the target datasets.

## Recording a review demo

Use a dedicated Google test account and made-up data, in a clean browser.

1. Show the full consent screen in English.
2. For each kind of change, decline once and show that nothing happened, then approve and show the
   result in Google. Do this for both Opensteer's prompt and Google's, if it appears.
3. For Drive, pick one file and show that Google withholds another.
4. Remove the account and show that the next call asks to reconnect. Opensteer deletes its saved
   sign-in but doesn't revoke access at Google.

If you turn on Model Armor, keep payload logging off for real data.
