// Evaluated in the plugin page alongside the SDK's transport. All Home reads and commands
// go through the connection's tools, including the compatibility methods below.
export const appSdkMethods = `
  const homeTool=(name,input={},options)=>callApi('home.tools.call',{name,input},options);
  const sdkError=(code,message)=>Object.assign(new Error(message),{code});
  const homeToolValue=async(name,input,options)=>{
    const result=await homeTool(name,input,options);
    if(result.isError){
      const error=result.structuredContent?.error;
      throw Object.assign(new Error(error?.message||result.content?.[0]?.text||'Home tool failed.'),error);
    }
    return result.structuredContent??result.content?.[0]?.text;
  };
  const readTask=async(taskId,limit)=>{
    const result=await homeToolValue('opensteer_task_read',{taskId,limit});
    if(result.task.listed===false)throw sdkError('not_found','That item is unavailable.');
    return result;
  };
  const summarizeTask=(task)=>({
    id:task.id,
    title:task.title??'Task',
    status:task.status,
    done:task.doneAt!=null,
    accessMode:task.accessMode??'approval-required',
    folder:task.folder??null,
    icon:task.icon??null,
    color:task.color??'slate',
    pendingRequestCount:task.pendingRequests,
    createdAt:task.createdAt??task.updatedAt,
    updatedAt:task.updatedAt,
  });
  const pageItems=async(load,end)=>{
    const items=[];
    const seen=new Set();
    let cursor;
    do{
      const page=await load(cursor,items.length);
      items.push(...page.items);
      cursor=page.cursor;
      if(!cursor||seen.has(cursor)||items.length>=end)break;
      seen.add(cursor);
    }while(true);
    return items;
  };
  const command=async(command,options)=>{
    if(!options?.idempotencyKey)return homeToolValue('opensteer_command',{command},options);
    // A typed write can send more than one command. Retrying uses the same key for each step.
    const bytes=new TextEncoder().encode(JSON.stringify([options.idempotencyKey,command.type]));
    const digest=await crypto.subtle.digest('SHA-256',bytes);
    const idempotencyKey=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    return homeToolValue('opensteer_command',{command},{idempotencyKey});
  };
  const typedMethods=Object.freeze({
    'tasks.list':async({limit=50,includeDone,query,folder})=>{
      if(!Number.isInteger(limit)||limit<1||limit>200)throw sdkError('bad_request','Use a task limit from 1 to 200.');
      const tasks=await pageItems(async(cursor,count)=>{
        const page=await homeToolValue('opensteer_task_list',{
          limit:Math.min(50,limit-count),
          ...(cursor?{cursor}:{}),
          ...(includeDone?{}:{done:false}),
          ...(query?.trim()?{query}:{}),
          ...(folder?{folder}:{}),
        });
        return {items:page.tasks,cursor:page.nextCursor};
      },limit);
      return {tasks:tasks.map(summarizeTask)};
    },
    'tasks.get':async({taskId,limit=50})=>{
      const {task,items}=await readTask(taskId,limit);
      return {
        task:summarizeTask(task),
        messages:items.filter(item=>item.type==='message').map(item=>({
          id:item.itemId,
          role:item.author?.kind==='human'?'user':item.author?.kind,
          text:item.text??'',
          createdAt:item.createdAt,
        })),
      };
    },
    'tasks.create':async(params,options)=>{
      const created=await homeToolValue('opensteer_task_create',params,options);
      return created.threadId?{task:summarizeTask((await readTask(created.threadId,1)).task)}:created;
    },
    'tasks.send':async({taskId,text},options)=>{
      const result=await command({type:'thread.sendMessage',threadId:taskId,delivery:'queue',content:[{type:'text',text}]},options);
      return result.status==='done'?{accepted:true}:result;
    },
    'tasks.update':async({taskId,title,done,icon},options)=>{
      const updates=[
        ...(title===undefined?[]:[{type:'thread.rename',threadId:taskId,title}]),
        ...(done===undefined?[]:[{type:'thread.done.set',threadId:taskId,done}]),
        ...(icon===undefined?[]:[{type:'thread.icon.set',threadId:taskId,icon}]),
      ];
      if(!updates.length)throw sdkError('bad_request','Specify at least one field to update (title, done, or icon).');
      for(const update of updates){
        const result=await command(update,options);
        if(result.status!=='done')return result;
      }
      return {task:summarizeTask((await readTask(taskId,1)).task)};
    },
    'tasks.interrupt':async({taskId},options)=>{
      const result=await homeToolValue('opensteer_task_interrupt',{taskId},options);
      return typeof result==='object'&&'interruptedRunId' in result?{interrupted:result.interruptedRunId!==null}:result;
    },
    'requests.list':async({taskId,limit=50})=>{
      const {requests}=await homeToolValue('opensteer_request_list',{...(taskId?{taskId}:{}),limit,status:'pending'});
      return {requests:requests.map(request=>({
        id:request.id,
        threadId:request.originatingTaskId??null,
        kind:request.kind,
        status:request.status,
        title:request.title??request.kind,
        createdAt:request.createdAt,
      }))};
    },
    'tabs.list':async(params)=>{
      const result=await homeToolValue('tab_list',params);
      if(!result.tabs)return result;
      return {tabs:result.tabs.map(({tabId,kind,title,url,pluginId,groupId})=>({
        tabId,kind,title,
        ...(url?{url}:{}),
        ...(pluginId?{appId:pluginId}:{}),
        groupId:groupId??null,
      })),groups:result.groups??[]};
    },
    'tabs.open':({target},options)=>command({
      type:'tab.open',
      target:target.kind==='app'?{kind:'plugin',pluginId:target.appId}:{kind:'page',url:target.url,guest:true},
    },options),
    'tabs.close':({tabIds},options)=>command({type:'tab.close',tabIds},options),
    'tabs.organize':(params,options)=>command({...params,type:'tab.organize'},options),
    'apps.list':async({query})=>{
      const plugins=await pageItems(async(cursor)=>{
        const page=await homeToolValue('opensteer_plugin_list',{
          hasPage:true,
          ...(query?.trim()?{query:query.trim()}:{}),
          ...(cursor?{cursor}:{}),
        });
        return {items:page.plugins,cursor:page.cursor};
      },Infinity);
      return {apps:plugins.filter(plugin=>plugin.version!==null).map(({id,name,server,version})=>({
        appId:id,name,kind:server?'server':'html',state:server?.state??'running',version,
      }))};
    },
    'automations.list':async({limit=50})=>{
      const {automations}=await homeToolValue('opensteer_automation_list',{limit});
      return {automations:(automations??[]).map(({id,name,kind,status,taskId,createdAt,updatedAt})=>({
        id,name,kind,status,anchorThreadId:taskId,createdAt,updatedAt,
      }))};
    },
  });
  const sdkCall=async(method,params,options)=>Object.hasOwn(typedMethods,method)
    ?typedMethods[method](params??{},options)
    :callApi(method==='tools.list'?'home.tools.list':method,params,options);
`;
