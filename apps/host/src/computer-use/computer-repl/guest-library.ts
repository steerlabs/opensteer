// This program runs inside QuickJS. Only the two captured bridge functions cross
// the worker boundary; handles and snapshots never leave their Run's context.
export const computerGuestLibrary = String.raw`
(() => {
  const bridge = globalThis.__computerCall;
  const write = globalThis.__computerPrint;
  // A connected agent's script finds what it holds with discover; a task's, with computer_apps.
  const lookupNext = globalThis.__computerConnection ? "Use target, or call discover to see what is shared with you." : "Call computer_apps to find targets and access instructions.";
  delete globalThis.__computerCall;
  delete globalThis.__computerPrint;
  class ComputerError extends Error {
    constructor(code, message, performed = [], next = null) { super(message); this.name = "ComputerError"; this.code = code; this.performed = performed; this.next = next; }
  }
  async function call(operation, target = null, args = {}) {
    const result = JSON.parse(await bridge(JSON.stringify({operation,target,args})));
    if (result.error) throw Object.assign(new ComputerError(result.error.code,result.error.message,result.error.performed), result.error);
    return result.value;
  }
  globalThis.ComputerError = ComputerError;
  globalThis.print = (...values) => write(values.map(value => typeof value === "string" ? value : JSON.stringify(value)).join(" "));
  globalThis.sleep = ms => call("sleep",null,{ms});
  globalThis.apps = () => call("apps");
  globalThis.phones = () => call("phones");
  async function resolve(kind, query, computer) {
    const entries = await call(kind,null,{query:String(query),...(computer?{computer:String(computer)}:{})});
    const q = String(query).toLowerCase();
    const matches = entries.filter(entry => [entry.id,entry.name,entry.bundleId,entry.computerId].some(value => value && value.toLowerCase() === q) && (!computer || entry.computer === computer));
    if(matches.length !== 1) throw new ComputerError("not_found",matches.length ? "Choose one: " + matches.map(entry=>kind === "phones" ? entry.name+" (computerId "+entry.computerId+")" : entry.name+" on "+entry.computer).join(", ") : "No visible " + (kind === "apps" ? "app" : "phone") + " matches " + query + ".", [], lookupNext);
    if(matches[0].blocked) { const {code,message,next}=matches[0].blocked; throw new ComputerError(code,message,[],next); }
    return matches[0];
  }
  const windowStates = new Map();
  class App {
    constructor(entry) { this.id=entry.id; this.name=entry.name; this.computer=entry.computer; }
    windows() { return call("windows",this.id); }
    async window(id = null) {
      const result = await call("bind",this.id,{windowId:id});
      const info = result.window;
      const key = this.id + ":" + info.ref;
      let state=windowStates.get(key);
      if(!state) {state={snapshot:null,ref:info.ref};windowStates.set(key,state);}
      return new Window(this.id,info,state,result.tabId);
    }
  }
  function target(value) { return typeof value === "number" ? {index:value} : Array.isArray(value) ? {x:value[0],y:value[1]} : value; }
  class Window {
    #app; #state;
    constructor(app, info, state, tabId) { this.#app=app; this.#state=state; this.windowId=info.windowId; this.title=info.title; Object.defineProperty(this,"tabId",{value:tabId,enumerable:true}); }
    async observe({screenshot=false,emit=true}={}) {
      const result=await call("observe",this.#app,{window:this.#state.ref,includeScreenshot:screenshot,emit});
      this.#state.snapshot=result.observation.snapshot;
      return result.observation;
    }
    async #act(operation,actions) {
      // Snapshot is read at FIFO dispatch, after earlier observations settle.
      return call(operation,this.#app,{window:this.#state.ref,actions});
    }
    click(value,{button="left",count=1}={}) {return this.#act("click",[{type:"click",target:target(value),button,count}]);}
    type(text,{into}={}) {return this.#act("type",[{type:"type",text,...(into === undefined ? {} : {target:target(into)})}]);}
    key(keys) {return this.#act("key",[{type:"key",keys}]);}
    setValue(index,value) {return this.#act("setValue",[{type:"setValue",index,value}]);}
    scroll(value,direction,amount=1) {return this.#act("scroll",[{type:"scroll",target:target(value),direction,amount}]);}
    act(actions) {return this.#act("act",actions);}
  }
  globalThis.app = async (query,{computer}={}) => new App(await resolve("apps",query,computer));
  const phoneFacts=["definitionId","platform","navigation","actions","access","blocked"];
  class Phone {
    constructor(entry) {
      Object.defineProperty(this,"tabId",{value:entry.tabId,enumerable:true});
      this.id=entry.thingId ?? entry.id;
      this.name=entry.name;
      this.computerId=entry.computerId;
      this.#updateFacts(entry);
    }
    #updateFacts(entry) {
      if (entry) for(const key of phoneFacts) if(entry[key] !== undefined) this[key]=entry[key];
    }
    async #facts() {
      if(this.navigation === undefined) {
        this.#updateFacts((await call("phones")).find(candidate=>candidate.id === this.id));
      }
      return this;
    }
    async observe() {
      const result=await call("observe",this.id);
      this.#updateFacts(result.controls);
      return result.observation ?? result.status;
    }
    async act(actions) {
      const result=await call("act",this.id,{actions});
      this.#updateFacts(result.controls);
      return result.observation ?? result.status ?? null;
    }
    async release() {return call("release",this.id);}
    installedApps({query="",limit=50,offset=0}={}) {return call("installedApps",this.id,{query,limit,offset});}
    tap(value) {return this.act([{type:"tap",target:target(value)}]);}
    longPress(value,durationMs=500) {return this.act([{type:"longPress",target:target(value),durationMs}]);}
    swipe(from,to,durationMs=300) {return this.act([{type:"swipe",from:target(from),to:target(to),durationMs}]);}
    drag(from,to,durationMs=500) {return this.act([{type:"drag",from:target(from),to:target(to),durationMs}]);}
    type(text,{into}={}) {return this.act([{type:"type",text,...(into === undefined ? {} : {target:target(into)})}]);}
    clear(value) {return this.act([{type:"clear",target:target(value)}]);}
    async navigate(to) {
      const {navigation}=await this.#facts();
      if(navigation && (this.platform !== "ios" || navigation.length > 0) && !navigation.includes(to)) throw new ComputerError("unsupported-navigation",this.name+" has no "+to+" button. It offers: "+(navigation.join(", ") || "none")+".");
      return this.act([{type:"navigate",to}]);
    }
    launch(appId) {return this.act([{type:"launch",appId}]);}
    scroll(value,direction,amount=1) {return this.act([{type:"scroll",target:target(value),direction,amount}]);}
    wake() {return this.act([{type:"wake"}]);}
    async unlock(...given) {
      if(given.length) throw new ComputerError("failed","unlock() takes no passcode, and nothing was sent to "+this.name+". Call it without one.");
      return this.act([{type:"unlock"}]);
    }
    wait(ms) {return this.act([{type:"wait",ms}]);}
  }
  globalThis.phone = async query => {
    const entry = await resolve("phones",query);
    return new Phone({...entry,...await call("bind",entry.id)});
  };
  globalThis.tab = async tabId => {
    const result = await call("tab",tabId);
    if (result.kind === "phone") return new Phone(result);
    const info = result.window;
    const key = result.thingId + ":" + info.ref;
    let state = windowStates.get(key);
    if (!state) {state={snapshot:null,ref:info.ref};windowStates.set(key,state);}
    return new Window(result.thingId,info,state,result.tabId);
  };
  if (globalThis.__computerConnection) {
    delete globalThis.__computerConnection;
    const bindTarget = async () => {
      const [entry] = await call("apps");
      if (entry) {
        if (entry.blocked) throw Object.assign(new ComputerError(entry.blocked.code, entry.blocked.message), { next: entry.blocked.next });
        return new App(entry);
      }
      const [phone] = await call("phones");
      if (!phone) throw new ComputerError("not_found", "The shared app or phone is unavailable.");
      if (phone.blocked) throw Object.assign(new ComputerError(phone.blocked.code, phone.blocked.message), { next: phone.blocked.next });
      return new Phone({...phone,...await call("bind",phone.id)});
    };
    Object.defineProperty(globalThis, "target", { get: bindTarget });
    globalThis.tab = async () => {
      throw new ComputerError("not_found", "Use target for the shared app or phone (app() or phone()). See help().");
    };
    globalThis.help = () => print([
      "Computer script globals: await target (the app or phone named in the tool call), print(...values), sleep(ms), help(). Legacy app(query, {computer}), apps(), phone(query) and phones() reach the same target.",
      "App: id, name, computer; await windows() to list windows, await window(windowId) to bind one, or await window() for the default.",
      "Window: tabId, windowId, title; observe({screenshot,emit}), click(target,{button,count}), type(text,{into}), key(keys), setValue(index,value), scroll(target,direction,amount), act(actions).",
      "Phone: tabId, id, name, computerId, definitionId, platform, navigation, actions, access, blocked; observe(), act(actions), tap(target), longPress(target,durationMs), swipe(from,to,durationMs), drag(from,to,durationMs), type(text,{into}), clear(target), navigate(to), installedApps({query,limit,offset}), launch(appId), scroll(target,direction,amount), wake(), unlock(), wait(ms), release().",
      "Await actions. Observe before using indices or coordinates. Targets can be an index or [x,y]. Use only actions offered by that phone.",
      "A scroll's amount is how many steps it scrolls (three lines each in a Mac app, one swipe each on a phone), a whole number from 1 to 20.",
    ].join("\n"));
  }
})();
`;

// Captured before any script runs and called by the worker inside the failing
// call's slice. It cuts a thrown value down to bounded string fields in the
// guest, so the Host reads only string primitives it has measured.
export const computerFailureLibrary = String.raw`
(() => {
  const asString = String;
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const isArray = Array.isArray;
  const text = (value, units) => typeof value === "string" ? slice(value, 0, units) : undefined;
  globalThis.__computerFailure = value => {
    const object = typeof value === "object" && value !== null;
    const message = slice(asString(object && "message" in value ? value.message : value), 0, 8192);
    if (!object) return [message];
    const performed = [];
    const receipts = value.performed;
    if (isArray(receipts))
      for (let i = 0; i < receipts.length && performed.length < 160; i++)
        if (typeof receipts[i] === "string") performed[performed.length] = slice(receipts[i], 0, 2048);
    return [message, text(value.code, 128), text(value.next, 2000), performed,
      text(value.machineId, 257), text(value.capability, 257), text(value.machineName, 257)];
  };
})();
`;
