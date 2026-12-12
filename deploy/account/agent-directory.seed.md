# Agent directory sources

The [seed file](agent-directory.seed.json) lists the exact OAuth redirect origins
reviewed on 2026-11-20. These are the sources for that review.

- [ChatGPT authentication](https://developers.openai.com/plugins/build/auth) and [client metadata](https://chatgpt.com/oauth/client.json)
- [Claude connectors](https://claude.com/docs/connectors/building/authentication)
- [Cursor web and cloud agents](https://cursor.com/docs/mcp)
- [Gemini Enterprise](https://docs.cloud.google.com/gemini/enterprise/docs/connectors/custom-mcp-server/set-up-custom-mcp-server) and [Google support](https://support.google.com/g/answer/17106276?hl=en)
- [Perplexity connectors](https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors)

Loopback addresses, local app links and shared redirect services do not
identify a single agent by HTTPS origin.
