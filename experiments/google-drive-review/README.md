# Google Drive OAuth review build

Scope: non-sensitive `https://www.googleapis.com/auth/drive.file` (avoids CASA restricted-scope
assessment).

## Demo checklist

1. In the review Cloud project, enable Drive API, Drive MCP API, and Google Picker API; create a Web
   OAuth client for an AI-powered agent with the Host's redirect. Install this folder in a review
   Host, connect a dedicated test account, and record the English consent screen.
2. Create two private sample files in Drive. In an external review Picker page (`PickerBuilder.setAppId`
   set to the project number), select only the first file and record its ID.
3. Run **Check connection**. Verify search/recent finds the selected file and reads it by ID; verify
   Google withholds the unselected second file by ID.
4. Create **Opensteer Drive review** with synthetic text (approve Opensteer + any Google form).
   Request rename via `update_file`: decline Opensteer (verify unchanged), approve Opensteer +
   decline Google form if shown (verify unchanged), then approve both and verify renamed.
5. Enable Google MCP inspection and blocking in the review project's Model Armor floor settings;
   verify benign text passes and a synthetic filter-matching fixture is blocked. Keep payload
   logging off for real data.
6. Remove the account in **Plugins → Connected accounts**, verify Google revocation and blocked
   re-use, and delete the sample files.

[Drive scope guidance](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Drive MCP setup](https://developers.google.com/workspace/drive/api/guides/configure-mcp-server) · [Model Armor setup](https://developers.google.com/workspace/guides/configure-mcp-security)
