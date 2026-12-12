import {report, type Build} from "../protocol.ts";

// Bound even the free-form JSON in events, log messages and span attributes.
// A shared subobject can expand many times when serialized for the Home.
export function boundedJson(value:unknown,limit=4*1024*1024):void{
  const encoder=new TextEncoder();
  function visit(item:unknown,depth:number){
    if(depth>64 || (limit-=2)<0)throw new Error("Plugin data exceeds the report limit");
    if(typeof item==="string")limit-=encoder.encode(JSON.stringify(item)).length;
    else if(item && typeof item==="object"){
      if(!Array.isArray(item) && Object.getPrototypeOf(item)!==Object.prototype && Object.getPrototypeOf(item)!==null)
        throw new Error("Expected plain plugin data");
      for(const key of Object.keys(item)){
        if(!Array.isArray(item))visit(key,depth+1);
        visit((item as Record<string,unknown>)[key],depth+1);
      }
    }else if(typeof item==="function" || typeof item==="bigint")throw new Error("Expected plain plugin data");
    else limit-=String(item).length;
    if(limit<0)throw new Error("Plugin data exceeds the report limit");
  }
  visit(value,0);
}

export function checkedReport(raw:unknown,build:Build){
  boundedJson(raw);
  const parsed=report.safeParse(raw);
  if(!parsed.success)throw new Error("Invalid plugin report at "+parsed.error.issues[0]?.path.join("."));
  const data=parsed.data;
  if(data.status.build!==build)throw new Error("Report names a different build");
  const clip=(text:string)=>text.slice(0,2000);
  const failure=data.status.failure;
  if(failure){
    failure.message=clip(failure.message);
    failure.settings=failure.settings.map(clip);
  }
  for(const parked of data.status.parked)parked.name=clip(parked.name);
  return data;
}
