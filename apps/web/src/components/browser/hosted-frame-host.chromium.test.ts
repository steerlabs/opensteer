import { build } from "esbuild";
import { chromium, webkit } from "playwright-core";
import { expect, it } from "vitest";
import { frameShortcuts } from "./hosted-frame-host.js";

it("leaves the native menu sole ownership of its chords", () => {
  const keys = frameShortcuts(true, true);
  expect(keys.filter((k) => k.key === "r")).toEqual([
    { key: "r", mods: ["cmd"], menu: true },
    { key: "r", mods: ["cmd", "shift"], menu: true },
  ]);
  expect(frameShortcuts(false, false).some((k) => k.menu)).toBe(false);
  expect(keys.find((k) => k.key === "p")).toEqual({ key: "p", mods: ["cmd"] });
});

it("binds the correct cross-origin frame, transfers one port and drops it on sign-out", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
      import {webFrameHost} from "./apps/web/src/components/browser/hosted-frame-host.ts";
      import {HostedBrowserFrame} from "./packages/client/src/host/hosted-browser-frame.ts";
      const stage=document.querySelector("main"),out=document.querySelector("output");
      const host=webFrameHost(stage,{watch:false,desktop:false});
      const frame=new HostedBrowserFrame({browserId:"test",watch:false},{
        open:async()=>({url:"https://frame.example/run/browser.html?ticket=once"})
      },phase=>document.body.dataset.phase=phase,event=>{
        out.textContent+=event.t+" ";
        if(event.t==="connected")frame.send({t:"reload",tabId:"one"});
      },()=>{});
      frame.mount(host);
      window.addEventListener("return-focus",()=>frame.send({t:"focus"}));
      document.querySelector("button").onclick=()=>frame.signOut();
      frame.visibility(true,true,"one");
    `,
      resolveDir: process.cwd(),
    },
    platform: "browser",
    bundle: true,
    write: false,
    format: "iife",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let navigations = 0;
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const html = (body: string) => route.fulfill({ contentType: "text/html", body });
      if (url.href === "https://app.example/")
        return html(
          '<main></main><output></output><button>Sign out</button><iframe title="sibling" src="https://frame.example/other"></iframe>',
        );
      if (url.href === "https://frame.example/other")
        return html(
          "<button onclick=\"parent.postMessage({t: 'open',reason:'ended'},'https://app.example')\">Send</button>",
        );
      if (url.hostname !== "frame.example" || url.pathname !== "/run/browser.html")
        return route.abort();
      navigations++;
      expect(url.searchParams.get("parent")).toBe("https://app.example");
      expect(url.searchParams.get("tab")).toBe("one");
      expect(url.searchParams.get("ticket")).toBe("once");
      return html(String.raw`
        <output></output><dialog open><input aria-label="Prompt"></dialog><script>
          const app="https://app.example";
          onmessage=({data,ports,origin,source})=>{
            if(origin!==app||source!==parent||data.t!=="connect"||ports.length!==1)return;
            const port=ports[0];
            port.onmessage=({data})=>document.querySelector("output").textContent+=data.t;
            port.postMessage({t:"connected",v:1,caps:{}});
            parent.postMessage({t:"status",state:"ended"},app);
            port.postMessage({t:"focus",in:true});
          };
          parent.postMessage({os:"browser",t:"ready",speaks:[1]},app);
          parent.postMessage({os:"browser",t:"ready",speaks:[1]},app);
        </script>
      `);
    });
    await page.goto("https://app.example/");
    const length = await page.evaluate(() => history.length);
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    await page
      .frameLocator("main iframe")
      .locator("output")
      .filter({ hasText: "reload" })
      .waitFor({ timeout: 5000 });
    await page.frameLocator('[title="sibling"]').getByRole("button").click();
    await page.evaluate(() => {
      const source = document.querySelector("main iframe") as HTMLIFrameElement;
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://other.example",
          source: source.contentWindow,
          data: { t: "open", reason: "ended" },
        }),
      );
    });
    expect(await page.locator("output").textContent()).toBe("connected focus ");
    expect(await page.locator("body").getAttribute("data-phase")).toBe("live");
    expect(await page.evaluate(() => history.length)).toBe(length);
    expect(await page.locator("main iframe").getAttribute("src")).toBeNull();
    expect(await page.locator("main iframe").getAttribute("sandbox")).toBeNull();
    expect(await page.locator("main iframe").getAttribute("allow")).toContain("display-capture");
    const child = page.frames().find((frame) => frame.url().includes("/run/browser.html"))!;
    // location.replace leaves src unset. Check the effective permissions inside
    // the hosted document, not just the text on the parent element.
    const features = [
      "clipboard-read",
      "clipboard-write",
      "geolocation",
      "camera",
      "microphone",
      "display-capture",
      "fullscreen",
      "autoplay",
      "picture-in-picture",
      "screen-wake-lock",
    ];
    const allowed = await child.evaluate((names) => {
      const { featurePolicy } = document as Document & {
        featurePolicy: { allowsFeature(name: string): boolean };
      };
      return names.filter((name) => featurePolicy.allowsFeature(name));
    }, features);
    expect(allowed).toEqual(features);
    expect((await page.locator("main iframe").getAttribute("allow"))?.split("; ")).toEqual(
      features.map((name) => name + " https://frame.example"),
    );
    // Transfer from the app, then deliver a late request while the person is typing
    // in a cross-origin prompt. Refocusing the outer iframe can blur that input.
    const outer = page.locator("main iframe");
    await outer.evaluate((el) => {
      const focus = el.focus.bind(el);
      el.focus = (options) => {
        el.dataset.transfers = String(Number(el.dataset.transfers ?? 0) + 1);
        focus(options);
      };
    });
    const returnFocus = () => page.evaluate(() => window.dispatchEvent(new Event("return-focus")));
    await returnFocus();
    await child.locator("output").filter({ hasText: "reloadfocus" }).waitFor();
    expect(await outer.evaluate((el) => document.activeElement === el)).toBe(true);
    const prompt = child.getByLabel("Prompt");
    await prompt.click();
    await page.keyboard.type("first");
    await returnFocus();
    await child.locator("output").filter({ hasText: "reloadfocusfocus" }).waitFor();
    await page.keyboard.type(" second");
    expect(await prompt.inputValue()).toBe("first second");
    expect(await outer.getAttribute("data-transfers")).toBe("1");
    expect(navigations).toBe(1);
    await page.getByText("Sign out").click();
    expect(await page.locator("main iframe").count()).toBe(0);
    expect(await page.locator("body").getAttribute("data-phase")).toBe("signedOut");
  } finally {
    await browser.close();
  }
});

it("accepts an early sleep signal only from the current Watch before transferring its port", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
        import { webFrameHost } from "./apps/web/src/components/browser/hosted-frame-host.ts";
        const host=webFrameHost(document.querySelector("main"),{watch:true,desktop:false});
        host.load("https://frame.example/preview", message=>{
          document.querySelector("output").textContent+=message.t+" ";
          if(message.t==="ready") host.post({os:"browser",t:"connect",v:1});
        },()=>{});
      `,
      resolveDir: process.cwd(),
    },
    platform: "browser",
    bundle: true,
    write: false,
    format: "iife",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          route.request().url() === "https://app.example/"
            ? '<main></main><output></output><iframe title="sibling" src="https://frame.example/other"></iframe>'
            : `<button>Sleep</button><button>Wake</button><script>
        const send = (t) => parent.postMessage({os:"browser",t,speaks:[1]},"https://app.example");
        document.querySelector("button").onclick=()=>send("asleep");
        document.querySelector("button+button").onclick=()=>send("ready");
        onmessage=({ports})=>{ports[0].postMessage({os:"browser",t:"asleep"});ports[0].postMessage({t:"connected"})};
      </script>`,
      }),
    );
    await page.goto("https://app.example/");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const watch = page.frameLocator("main iframe");
    await watch.locator("button").first().waitFor();
    await page.frameLocator('[title="sibling"]').getByText("Sleep").click();
    await page.evaluate(() => {
      const source = document.querySelector<HTMLIFrameElement>("main iframe")!.contentWindow;
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://other.example",
          source,
          data: { os: "browser", t: "asleep" },
        }),
      );
    });
    await watch.getByText("Sleep").evaluate((element: HTMLElement) => element.click());
    await watch.getByText("Wake").evaluate((element: HTMLElement) => element.click());
    await page.waitForFunction(() =>
      document.querySelector("output")?.textContent?.includes("connected"),
    );
    await watch.getByText("Sleep").evaluate((element: HTMLElement) => element.click());
    expect(await page.locator("output").textContent()).toBe("asleep ready connected ");
    expect(await page.locator("main iframe").getAttribute("allow")).toBeNull();
  } finally {
    await browser.close();
  }
});

it("routes a desktop video hold through the current origin lease and stops before revocation", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
        import { webFrameHost } from "./apps/web/src/components/browser/hosted-frame-host.ts";
        import { HostedBrowserFrame } from "./packages/client/src/host/hosted-browser-frame.ts";
        const out=document.querySelector("output"), stage=document.querySelector("main");
        const host=webFrameHost(stage, {
          watch:false, desktop:true, presence: async()=>false,
          setFrameOrigin:async(id,origin)=>{out.textContent += (origin?"load":"drop")+":"+id+" "},
          setFrameScreenAwake:async(id,on)=>{out.textContent += (on?"on":"off")+":"+id+" "},
        });
        const frame=new HostedBrowserFrame({browserId:"test",watch:false},{
          open:async()=>({url:"https://frame.example/run/browser.html?ticket=once"})
        },()=>{},()=>{},()=>{});
        const detach=frame.mount(host);
        document.querySelector("button").onclick=detach;
        frame.visibility(true,true,"one");
      `,
      resolveDir: process.cwd(),
    },
    platform: "browser",
    bundle: true,
    write: false,
    format: "iife",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          route.request().url() === "https://app.example/"
            ? "<main></main><output></output><button>Remove</button>"
            : `<script>
              onmessage=({ports,data})=>{
                const port=ports[0];
                if(!data.caps.screenAwake||!data.caps.presence)return;
                port.postMessage({t:"connected",v:1,caps:{screenAwake:true}});
                port.postMessage({t:"tabs",active:"one",tabs:[{id:"one",url:"",title:"",icon:"",
                  canGoBack:false,canGoForward:false,popup:false,openerId:null,crashed:false,unresponsive:false}]});
                port.postMessage({t:"video-playing",tabId:"one",on:true});
              };
              parent.postMessage({os:"browser",t:"ready",speaks:[1]},"https://app.example");
            </script>`,
      }),
    );
    await page.goto("https://app.example/");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const out = page.locator("output");
    await out.filter({ hasText: "on:" }).waitFor({ timeout: 5000 });
    expect(await page.locator("main iframe").getAttribute("allow")).not.toContain(
      "screen-wake-lock",
    );
    await page.getByText("Remove").click();
    const log = (await out.innerText()).trim().split(" ");
    const id = log[0]!.split(":")[1];
    expect(log).toEqual(["load:" + id, "on:" + id, "off:" + id, "drop:" + id]);
  } finally {
    await browser.close();
  }
});

it("disposes only the current failed document or port and never reloads its address", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
        import { webFrameHost } from "./apps/web/src/components/browser/hosted-frame-host.ts";
        import { HostedBrowserFrame } from "./packages/client/src/host/hosted-browser-frame.ts";
        let opens = 0;
        const frame = new HostedBrowserFrame({ browserId:"test", watch:false }, {
          open: async () => ({ url: "https://frame.example/run/browser.html?ticket=" + ++opens })
        }, phase => document.body.dataset.phase=phase, () => {}, () => {});
        frame.mount(webFrameHost(document.querySelector("main"), {watch:false,desktop:false}));
        document.querySelector("button").onclick = () => frame.retry();
        frame.visibility(true,true);
      `,
      resolveDir: process.cwd(),
    },
    platform: "browser",
    bundle: true,
    write: false,
    format: "iife",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const tickets: string[] = [];
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === "https://app.example")
        return route.fulfill({
          contentType: "text/html",
          body: '<main></main><button>Try again</button><iframe title="sibling" src="https://frame.example/other"></iframe>',
        });
      const ticket = url.searchParams.get("ticket");
      if (ticket) tickets.push(ticket);
      return route.fulfill({
        status: ticket === "1" ? 503 : 200,
        contentType: "text/html",
        body: `<button>Fail</button><script>
          const fail=()=>parent.postMessage({os:"browser",t:"start_failed"},"https://app.example");
          document.querySelector("button").onclick=fail;
          if (new URL(location.href).searchParams.get("ticket")==="2") {
            onmessage=({ports})=>{
              const port=ports[0];
              port.postMessage({t:"connected",v:1,caps:{}});
              fail();
              document.querySelector("button").onclick=()=>port.postMessage({t:"start_failed"});
            };
            parent.postMessage({os:"browser",t:"ready",speaks:[1]},"https://app.example");
          }
        </script>`,
      });
    });
    await page.goto("https://app.example/");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const child = page.frameLocator("main iframe").getByText("Fail");
    await child.waitFor();
    await page.frameLocator('[title="sibling"]').getByText("Fail").click();
    await page.evaluate(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: document.querySelector<HTMLIFrameElement>("main iframe")!.contentWindow,
          origin: "https://other.example",
          data: { os: "browser", t: "start_failed" },
        }),
      );
    });
    expect(await page.locator("body").getAttribute("data-phase")).toBe("connecting");
    const failed = async () => {
      await page.locator("main iframe").waitFor({ state: "detached" });
      expect(await page.locator("body").getAttribute("data-phase")).toBe("startFailed");
    };
    await child.click();
    await failed();
    expect(tickets).toEqual(["1"]);
    await page.getByText("Try again").click();
    await page.locator('body[data-phase="live"]').waitFor();
    await child.click();
    await failed();
    expect(tickets).toEqual(["1", "2"]);
  } finally {
    await browser.close();
  }
});

it("owns typing through a fresh admission and hands focus only to the selected page", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
        import {createRoot} from "react-dom/client";
        import {Frame} from "./src/components/browser/hosted-frame.tsx";
        import {HostedBrowserFrame} from "../../packages/client/src/host/hosted-browser-frame.ts";
        const begin = Promise.withResolvers();
        let snapshot={active:null};
        const listeners = new Set();
        const frame=new HostedBrowserFrame({browserId:"test",watch:false},{
          open:async()=>{await begin.promise;return {url:"https://frame.example/run/browser.html"}}
        },()=>{},event=>{
          if(event.t==="tabs")snapshot={active:event.active};
          document.body.dataset.event=event.t==="tabs"?event.active:event.t;
          for(const listener of listeners)listener(event);
        },()=>{});
        const browser={
          frame, guest: id=>id, select(){}, mount:host=>frame.mount(host),
          inputTab:()=>snapshot.active,subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
          visibility:(...args)=>frame.visibility(...args), send:data=>frame.send(data),
          onEvent:listener=>{listeners.add(listener);return()=>listeners.delete(listener)}
        };
        const root=createRoot(document.querySelector("main"));
        const show=shown=>root.render(<Frame browser={browser} tabId="one" shown={shown}/>);
        window.addEventListener("keydown",e=>{
          if(e.ctrlKey&&e.key==="k"&&!e.defaultPrevented)document.body.dataset.chord="yes"
        });
        window.onmessage=e=>{
          if(e.data==="admit")begin.resolve();
          if(e.data==="hide"||e.data==="show")show(e.data==="show");
        };
        show(true);
      `,
      resolveDir: process.cwd() + "/apps/web",
      loader: "tsx",
    },
    jsx: "automatic",
    platform: "browser",
    bundle: true,
    write: false,
    format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch();
  try {
    for (const field of [false, true]) {
      const scheme = field ? "light" : "dark";
      // Leave child media queries to Chromium. A context override forces every frame.
      const page = await browser.newPage({ colorScheme: null });
      await page.route("**/*", (route) =>
        route.fulfill({
          contentType: "text/html",
          body:
            route.request().url() === "https://app.example/"
              ? '<input aria-label="Address"><main style="position:relative;height:400px"></main>'
              : `<input aria-label="Page"><script>
            let port;
            onmessage=({ports,data})=>{
              if(data.t==="connect"){
                port=ports[0];port.onmessage=({data})=>{
                  if(data.t==="focus") document.querySelector("input").focus()
                };
                port.postMessage({t:"connected",v:1,caps:{}});
              } else if(port) port.postMessage({t:"tabs",active:data,tabs:["one","two"].map(id=>({
                id,url:"https://example.org",title:id,icon:"",canGoBack:false,canGoForward:false,
                popup:false,openerId:null,crashed:false,unresponsive:false
              }))});
            };
            parent.postMessage({os:"browser",t:"ready",speaks:[1]},"https://app.example");
          </script>`,
        }),
      );
      await page.goto("https://app.example/");
      await page.addStyleTag({
        content: `:root { color-scheme: ${scheme}; --surface-elevated: rgb(42 46 49) }`,
      });
      await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
      const main = page.locator("main");
      await main.locator("[data-live-page]").first().waitFor();
      const notice = page.getByText("Page isn't ready. Type again when it appears.");
      await page.keyboard.press("Control+k");
      expect(await page.locator("body").getAttribute("data-chord")).toBe("yes");
      expect(await notice.count()).toBe(0);
      await page.keyboard.type("x");
      expect(await notice.isVisible()).toBe(true);
      await page.evaluate(() => window.postMessage("admit", "*"));
      await page.waitForSelector('body[data-event="connected"]');
      const frame = main.locator("iframe");
      expect(
        await frame.evaluate((el) => [
          getComputedStyle(el).colorScheme,
          getComputedStyle(el).backgroundColor,
        ]),
      ).toEqual([scheme, "rgb(42, 46, 49)"]);
      expect(
        await page
          .frameLocator("iframe")
          .getByLabel("Page")
          .evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches),
      ).toBe(!field);
      const selected = () => frame.evaluate((el) => document.activeElement === el);
      const active = (id: string) =>
        frame.evaluate(
          (el, id) =>
            (el as HTMLIFrameElement).contentWindow!.postMessage(id, "https://frame.example"),
          id,
        );
      const address = page.getByLabel("Address");
      await address.click();
      await page.keyboard.type("address");
      if (!field) await main.click();
      await active("two");
      await page.waitForSelector('body[data-event="two"]');
      expect(await selected()).toBe(false);
      if (!field) await page.keyboard.down("z");
      await active("one");
      await page.waitForSelector('body[data-event="one"]');
      if (!field) {
        expect(await selected()).toBe(false);
        await page.keyboard.press("Shift");
        expect(await selected()).toBe(false);
        await page.keyboard.up("z");
      }
      await page.waitForFunction(
        () =>
          !document.querySelector("iframe")!.inert &&
          !document.querySelector("iframe")!.closest("[inert]"),
      );
      expect(await selected()).toBe(!field);
      expect(await notice.isVisible()).toBe(true);
      const input = page.frameLocator("iframe").getByLabel("Page");
      if (!field)
        await input.evaluate(
          (el) =>
            new Promise((resolve) =>
              document.activeElement === el
                ? resolve(true)
                : el.addEventListener("focus", () => resolve(true), { once: true }),
            ),
        );
      await page.keyboard.type("later");
      expect(await input.inputValue()).toBe(field ? "" : "later");
      expect(await address.inputValue()).toBe(field ? "addresslater" : "address");
      await notice.waitFor({ state: "hidden", timeout: 5000 });
      await page.evaluate(() => window.postMessage("hide", "*"));
      await page.evaluate(() => window.postMessage("show", "*"));
      expect(await frame.evaluate((el) => !!el.closest("[inert]"))).toBe(false);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 30000);

// WebKit may report the device preference inside a cross-origin frame. Check
// what is actually painted, including before the child runs its first script.
it("paints the panel through admission and selects the matching initial shell", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
        import {webFrameHost} from "./apps/web/src/components/browser/hosted-frame-host.ts";
        const host=webFrameHost(document.querySelector("main"),{watch:false,desktop:false});
        window.addEventListener("admit",()=>host.load("https://frame.example/browser.html?ticket=once",()=>{},()=>{}));
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: "browser",
  });
  const engines = process.env.OPENSTEER_TEST_WEBKIT === "1" ? [chromium, webkit] : [chromium];
  for (const engine of engines) {
    const browser = await engine.launch();
    try {
      for (const scheme of ["dark", "light", "normal"]) {
        const page = await browser.newPage({
          colorScheme: null,
          viewport: { width: 120, height: 80 },
        });
        const loads: (string | null)[] = [];
        const ground = scheme === "dark" ? [23, 23, 23] : [247, 245, 243];
        await page.route("https://app.example/", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<style>:root{color-scheme:${scheme};--surface-elevated:rgb(${ground.join(",")})}
            body{margin:0;background:red}main{height:80px}</style><main></main>`,
          }),
        );
        await page.route("https://frame.example/**", (route) => {
          const params = new URL(route.request().url()).searchParams;
          const chosen = params.get("appearance");
          loads.push(chosen);
          return route.fulfill({
            contentType: "text/html",
            body: `<meta name="color-scheme" content="${chosen ?? "light dark"}"><body data-ticket="${params.get("ticket")}">`,
          });
        });
        await page.goto("https://app.example/");
        await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
        const pixel = async () => {
          const png = await page.screenshot({ clip: { x: 26, y: 36, width: 2, height: 2 } });
          return page.evaluate(async (data) => {
            const image = new Image();
            image.src = "data:image/png;base64," + data;
            await image.decode();
            const context = document.createElement("canvas").getContext("2d")!;
            context.drawImage(image, 0, 0);
            return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
          }, png.toString("base64"));
        };
        expect(await pixel()).toEqual(ground);
        await page.evaluate(() => window.dispatchEvent(new Event("admit")));
        const shell = page.frameLocator("iframe").locator("body[data-ticket=once]");
        await shell.waitFor({ state: "attached" });
        expect(loads).toEqual([scheme === "normal" ? null : scheme]);
        if (scheme !== "normal") expect(await pixel()).toEqual(ground);
        await shell.evaluate((el) => (el.style.background = "rgb(6, 70, 119)"));
        expect(await pixel()).toEqual([6, 70, 119]);
        await page.evaluate(() => (document.documentElement.style.colorScheme = "light"));
        expect(await pixel()).toEqual([6, 70, 119]);
        expect(loads).toHaveLength(1);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
}, 30000);

it("carries a failure from the current recovery port and a button retry from the current window", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
   import {webFrameHost} from "./apps/web/src/components/browser/hosted-frame-host.ts";
   const host=webFrameHost(document.querySelector("main"),{watch:false,desktop:false});
   host.load("https://frame.example/run/browser.html",m=>{
     document.querySelector("output").textContent+=m.reason+(m.userRetry?"!":"")+" ";
   },()=>{});
 `,
      resolveDir: process.cwd(),
    },
    platform: "browser",
    bundle: true,
    write: false,
    format: "iife",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          new URL(route.request().url()).origin === "https://app.example"
            ? "<main></main><output></output>"
            : `<button>Retry</button><script>
 const reply=new MessageChannel();
 parent.postMessage({os:"browser",t:"open",reason:"unreachable"},"https://app.example",[reply.port1]);
 reply.port2.postMessage("startup");
 document.querySelector("button").onclick=()=>parent.postMessage({os:"browser",t:"open",reason:"startup",userRetry:true,tabId:"one"},"https://app.example");
 </script>`,
      }),
    );
    await page.goto("https://app.example/");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    await page.locator("output").filter({ hasText: "unreachable" }).waitFor();
    await page.frameLocator("iframe").getByText("Retry").click();
    await page.locator("output").filter({ hasText: "startup!" }).waitFor();
    expect(await page.locator("output").textContent()).toBe("unreachable startup startup! ");
  } finally {
    await browser.close();
  }
});

it("keeps the original display lease when recovery cancels a pending replacement", async () => {
  const bundle = await build({
    stdin: {
      contents: String.raw`
   import {webFrameHost} from "./apps/web/src/components/browser/hosted-frame-host.ts";
   import {HostedBrowserFrame} from "./packages/client/src/host/hosted-browser-frame.ts";
   const log=document.querySelector("output"), replacement=Promise.withResolvers();
   const request=(id,on)=>{log.textContent+=(on?"on":"off")+":"+id+" "};
   const host=webFrameHost(document.querySelector("main"),{
     watch:false,desktop:true,
     setFrameOrigin:async(id,origin)=>{
       log.textContent+=(origin?"load":"drop")+":"+id+" ";
       if(origin==="https://next.example"){
         document.querySelector("iframe").contentWindow.postMessage("recover","https://frame.example");
         await replacement.promise;
       }
     },
     setFrameScreenAwake:async(...args)=>request(...args)
   });
   let count=0;
   const frame=new HostedBrowserFrame({browserId:"test",watch:false},{
      open:async()=>({url:++count===1?"https://frame.example/browser.html":"https://next.example/browser.html"})
   },phase=>{if(count===2&&phase==="live")replacement.resolve()},()=>{},()=>{});
   frame.mount(host);frame.visibility(true,true);
 `,
      resolveDir: process.cwd(),
    },
    platform: "browser",
    bundle: true,
    write: false,
    format: "iife",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          new URL(route.request().url()).origin === "https://app.example"
            ? "<main></main><output></output>"
            : `<button>Play</button><script>
 onmessage=({ports})=>{
    const port=ports[0];
    port.postMessage({t:"connected",v:1,caps:{screenAwake:true}});
    port.postMessage({t:"tabs",active:"one",tabs:[{id:"one",url:"",title:"",icon:"",
         canGoBack:false,canGoForward:false,popup:false,openerId:null,crashed:false,unresponsive:false}]});
    onmessage=()=>port.postMessage({t:"status",state:"live",tabId:"one"});
    document.querySelector("button").onclick=()=>port.postMessage({t:"video-playing",tabId:"one",on:true});
    parent.postMessage({os:"browser",t:"open",reason:"unreachable"},"https://app.example");
 };
 parent.postMessage({os:"browser",t:"ready",speaks:[1]},"https://app.example");
 </script>`,
      }),
    );
    await page.goto("https://app.example/");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const out = page.locator("output");
    await out.filter({ hasText: "drop:" }).waitFor({ timeout: 5000 });
    await page.frameLocator("iframe").getByText("Play").click();
    await out.filter({ hasText: "on:" }).waitFor({ timeout: 5000 });
    const [original, other, drop, on] = (await out.innerText()).trim().split(" ");
    expect(drop).toBe(other!.replace("load:", "drop:"));
    expect(on).toBe(original!.replace("load:", "on:"));
  } finally {
    await browser.close();
  }
});
