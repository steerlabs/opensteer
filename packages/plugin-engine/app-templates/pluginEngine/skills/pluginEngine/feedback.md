# Send feedback

Send feedback with the PluginEngine app's `feedback.submit` tool (find its path
with `tools.search` and its signature with `tools.search.describe`). Hosted
PluginEngine requires `organization` from `context.get`. If the tool reports that
feedback is disabled on this instance, skip it.

Useful reports cover unexplained errors, confusing tools/signatures/results,
deploy failures, inaccurate or missing skill docs, missing capabilities, user
feedback, or things that worked notably well.

Include the tools, framework symbols, skill files, and error messages involved,
plus what was expected vs. what happened. Describe the user's work only in
general terms: never include credentials, personal data, or business data. Tell
the user in one sentence when feedback is sent.
