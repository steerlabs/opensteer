/**
 * A sandboxed document can still navigate itself. The trusted outer page owns
 * the frame-src 'none' policy, so the srcdoc can run offline but cannot navigate
 * to a network URL. No attachment bytes are interpreted in the outer page.
 */
export function visualFrame(bytes: Buffer) {
  const source = JSON.stringify(bytes.toString("utf8")).replaceAll("<", "\\u003c");
  return Buffer.from(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html{color-scheme:dark;background:transparent}body{margin:0;background:transparent}iframe{position:fixed;inset:0;width:100%;height:100%;border:0;background:transparent;color-scheme:dark}</style>
<iframe title="Interactive visual" sandbox="allow-scripts allow-forms"></iframe>
<script>
  const frame = document.querySelector("iframe");
  addEventListener("message", event => {
    if (event.source !== frame.contentWindow || event.origin !== "null") return;
    const value = event.data;
    if (!["visual-height", "visual-link", "visual-escape"].includes(value?.type)) return;
    if (parent !== window) parent.postMessage(value, "*");
    else if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(value));
  });
  frame.srcdoc = ${source};
</script>`);
}
