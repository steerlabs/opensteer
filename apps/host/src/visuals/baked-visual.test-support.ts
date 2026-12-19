/** A visual as Opensteer stored it while the runtime was still written into each document. */
export const bakedVisual = (head: string, body: string, height = 320) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root {color-scheme:light dark;--background:#fff;--foreground:#161616;--muted:#f2f3f4;--muted-foreground:#60636a;--primary:#2563eb;--border:#dedfe2}
    @media(prefers-color-scheme:dark){:root{--background:#171718;--foreground:#f7f7f8;--muted:#272729;--muted-foreground:#a3a3ac;--primary:#82adff;--border:#39393c}}
    body{font:15px/1.5 system-ui,sans-serif;color:var(--foreground);background:var(--background);margin:0;display:flow-root}
    img,svg,canvas,video{max-width:100%}*{box-sizing:border-box}
  </style><script>
  (function(){
    function emit(value){
      if(parent!==window) parent.postMessage(value,"*");
      else if(window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(value));
    }
    addEventListener("DOMContentLoaded",function(){
      let previous=0;
      const resize=function(){
        const body=document.body, style=getComputedStyle(body);
        const height=Math.ceil(Math.max(body.scrollHeight,body.getBoundingClientRect().height)+parseFloat(style.marginTop)+parseFloat(style.marginBottom));
        if(height!==previous){ previous=height;emit({type:"visual-height",height:height||${height}}); }
      };
      new ResizeObserver(resize).observe(document.body);
      resize();
    });
    addEventListener("click",function(e){
      const a=e.target.closest && e.target.closest("a[href]");
      if(!a || a.getAttribute("href").startsWith("#"))return;
      e.preventDefault();
      if(/^https?:$/.test(a.protocol))emit({type:"visual-link",url:a.href});
    },true);
  })();
  </script>${head}</head><body>${body}</body></html>`;
