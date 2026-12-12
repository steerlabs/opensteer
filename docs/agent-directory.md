# Verified agent directory

When you [connect an agent](connecting-an-agent.md) with OAuth, your Home checks the
redirect origin against a signed directory from Opensteer Account. A match identifies
the agent on the approval screen. You still choose what to share. If the directory
is unavailable and there is no usable cached copy, the agent appears unverified.

See the [directory entries and sources](../deploy/account/agent-directory.seed.md).
The Account image includes `node dist/agent-directory-operator-main.js --help`.
