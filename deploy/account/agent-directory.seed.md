# Verified Agent Directory Seed Provenance

Vendor sources behind [agent-directory.seed.json](agent-directory.seed.json). Every listed entry uses an exact `https://` OAuth redirect origin published in vendor docs or a Client ID Metadata Document (verified 2026-11-20).

## Verified entries

| `id`                | `origins`                                                       | Vendor source                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chatgpt`           | `https://chatgpt.com`                                           | <https://developers.openai.com/plugins/build/auth> · <https://chatgpt.com/oauth/client.json>                                                                        |
| `claude`            | `https://claude.ai`                                             | <https://claude.com/docs/connectors/building/authentication> (`claude.com` omitted: not listed)                                                                     |
| `cursor`            | `https://www.cursor.com`                                        | <https://cursor.com/docs/mcp> (Web / Cloud Agents callback only)                                                                                                    |
| `gemini-enterprise` | `https://vertexaisearch.cloud.google.com`                       | <https://docs.cloud.google.com/gemini/enterprise/docs/connectors/custom-mcp-server/set-up-custom-mcp-server> · <https://support.google.com/g/answer/17106276?hl=en> |
| `perplexity`        | `https://www.perplexity.ai`, `https://enterprise.perplexity.ai` | <https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors>                                                                        |

## Excluded or unverified products

- **Shared / ambiguous origins:** Microsoft Power Platform (shared origin across custom connectors); VS Code `https://vscode.dev/redirect` (generic bridge relaying to local `vscode://` editors); Mistral (`callback.mistral.ai` / `console.mistral.ai` only documented for specific tools, self-hosted uses per-deployment domains).
- **Loopback / custom URL scheme (cannot verify by origin):** Claude Code CLI, Cursor Desktop local flow (`localhost:8787` / `cursor://`), VS Code Desktop (`127.0.0.1:33418`), Zed (`127.0.0.1`), Gemini CLI (`localhost`), OpenAI Codex CLI (`127.0.0.1` / `localhost`).
- **No published redirect origin:** Grok (`grok.com/connectors`), Windsurf / Devin Local, consumer Gemini (`gemini.google.com`).
