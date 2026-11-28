import { afterEach,expect,it,vi } from 'vitest';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide,type DecisionContext } from '../lib/model';
import { searchMemories } from '../lib/memory';
import { advanceTask } from '../lib/engine';
import { createStore } from '../lib/store';
import { seedWorkspace } from '../lib/seed';
import { authorizeAction,decideApproval } from '../lib/permissions';
import { stamp,type ActionRecord,type Approval,type Store,type Task,type Trace } from '../lib/types';
import { createAgentWorker } from '../sandbox/worker.mjs';
import * as sandboxTransport from '../lib/sandbox';
vi.mock('../lib/config',()=>({modelSettings:async()=>({model:'gpt-4.1',baseUrl:'https://model.example.test/v1',apiKey:'test-key',embeddingModel:'test'})}));
vi.mock('../lib/memory',async importOriginal=>({...await importOriginal<typeof import('../lib/memory')>(),searchMemories:vi.fn(async()=>[])}));
afterEach(()=>vi.unstubAllGlobals());
it('Requests a strict structured decision readable by the executor',async()=>{
  let sent:any;
  const answer={kind:'reply',message:'I read the actual tool receipt.',toolName:null,argsJson:null,targetAgentId:null,deliverable:null,wakeAt:null};
  vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
    const request=JSON.parse(options.body);sent??=request;
    if(request.response_format?.json_schema?.schema?.properties?.accepted)return Response.json({id:'review-test',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:JSON.stringify({accepted:true,reason:'Request completed.',check:null,replanReason:null})},finish_reason:'stop'}]});
    return Response.json({id:'chat-test',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:JSON.stringify(answer)},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}});
  }));
  const agent={id:'a',name:'Files',role:'Files',instructions:'test',enabled:true};
  const context={task:{ownerId:'u',prompt:'Test',stack:[{agentId:'a',assignment:'test'}]},agent,room:{agentIds:['a']},agents:[agent],messages:[],tools:[]} as unknown as DecisionContext;
  expect(await decide({} as Store,context)).toEqual(answer);
  expect(sent.response_format.type).toBe('json_schema');
  expect(sent.response_format.json_schema.strict).toBe(true);
  expect(sent.response_format.json_schema.schema.required).toContain('kind');
});
it('Distinguishes a current failed receipt from historical tool messages',async()=>{
  let sent:any;
  const answer={kind:'reply',message:'The check failed and the result is unconfirmed.',toolName:null,argsJson:null,targetAgentId:null,deliverable:null,wakeAt:null};
  vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
    const request=JSON.parse(options.body);sent??=request;
    if(request.response_format?.json_schema?.schema?.properties?.accepted)return Response.json({id:'review-test',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:JSON.stringify({accepted:true,reason:'Disclosed the failure',check:null,replanReason:null})},finish_reason:'stop'}]});
    return Response.json({id:'chat-evidence',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:JSON.stringify(answer)},finish_reason:'stop'}]});
  }));
  const agent={id:'a',name:'Files',role:'Files',instructions:'test',enabled:true};
  const action={id:'current-action',taskId:'new-task',ownerId:'u',createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:01Z',action:{id:'current-action',name:'file.list',agentId:'a',args:{path:'notes'}},state:'completed',result:{ok:false,uncertain:false,output:'directory missing'}};
  const context={task:{id:'new-task',ownerId:'u',prompt:'Check the directory again',stack:[{agentId:'a',assignment:'Check the directory again'}]},agent,room:{agentIds:['a']},agents:[agent],tools:[],actions:[action],events:[{type:'tool_result',sequence:7,data:{actionId:'current-action'}}],messages:[{taskId:'old-task',role:'tool',agentId:'a',content:'The directory existed in the previous task'}]} as unknown as DecisionContext;
  await decide({} as Store,context);
  const prompt=JSON.parse(sent.messages.find((message:any)=>message.role==='user').content);
  expect(prompt['taskActions']).toEqual([expect.objectContaining({actionId:'current-action',agentId:'a',tool:'file.list',args:{path:'notes'},state:'completed',ok:false,uncertain:false,receiptSequence:7})]);
  expect(prompt['conversation'][0].taskId).toBe('old-task');
});
it('Repairs a missing explicit search with a real tool call',async()=>{
  const requests:any[]=[];
  const draft={kind:'reply',message:'I found that the user prefers concise writing.',toolName:null,argsJson:null,targetAgentId:null,deliverable:null,wakeAt:null};
  vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
    requests.push(JSON.parse(options.body));
    const output=requests.length===1?draft:{accepted:false,reason:'No saved-preference search ran in this task',check:{toolName:'memory.search',argsJson:'{"query":"writing preferences"}'},replanReason:null};
    return Response.json({id:'completion-check',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:JSON.stringify(output)},finish_reason:'stop'}]});
  }));
  const agent={id:'a',name:'Research',role:'Research',instructions:'test',enabled:true};
  const context={task:{id:'t',ownerId:'u',prompt:'Look up my writing preferences',stack:[{agentId:'a',assignment:'Find writing preferences'}]},agent,room:{agentIds:['a']},agents:[agent],messages:[],actions:[],events:[],tools:[{name:'memory.search',description:'Search saved memories'}]} as unknown as DecisionContext;
  const decision=await decide({} as Store,context);
  expect(decision).toMatchObject({kind:'tool',toolName:'memory.search',argsJson:'{"query":"writing preferences"}'});
  expect(requests).toHaveLength(2);
  const review=JSON.parse(requests[1].messages.find((message:any)=>message.role==='user').content);
  expect(review['taskActions']).toEqual([]);
  expect(review['backgroundMemories']).toBeUndefined();
});

const completedDraft={kind:'reply',message:'I completed all requested checks.',toolName:null,argsJson:null,targetAgentId:null,deliverable:null,wakeAt:null};
function reviewContext(toolNames:string[]=['memory.search']):DecisionContext{
  const agent={id:'a',name:'Research',role:'Research',instructions:'test',enabled:true};
  return {task:{id:'review-task',ownerId:'u',prompt:'Search saved preferences',stack:[{agentId:'a',assignment:'Find writing preferences'}]},agent,room:{agentIds:['a']},agents:[agent],messages:[],actions:[],events:[],tools:toolNames.map(name=>({name,description:name}))} as unknown as DecisionContext;
}
function stubCompletionReview(review:unknown,draft:unknown=completedDraft){
  const requests:any[]=[];
  vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
    const request=JSON.parse(options.body);requests.push(request);
    const isReview=!!request.response_format?.json_schema?.schema?.properties?.accepted;
    if(isReview&&review instanceof Response)return review.clone();
    return Response.json({id:'review-boundary',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:JSON.stringify(isReview?{replanReason:null,...review as object}:draft)},finish_reason:'stop'}]});
  }));
  return requests;
}

const jobPrompt='@Coordinator Find three open UK junior AI agent or full-stack development roles. Include application links, a comparison table and a seven-day preparation plan.';
const stoppedResearch={...completedDraft,message:'Indeed and LinkedIn blocked access. Should I switch platforms?'};
function blockedJobContext(){
  const context=reviewContext(['browser.open','browser.snapshot']);
  context.task.prompt=jobPrompt;
  context.task.stack=[{agentId:'steward',assignment:jobPrompt},{agentId:'a',assignment:'Research three open junior UK roles'}];
  context.actions=['https://uk.indeed.com/jobs?q=junior','https://uk.linkedin.com/jobs'].map((url,index)=>({
    ...stamp('u','job-read-'+index),taskId:context.task.id,action:{id:'job-read-'+index,name:'browser.open',args:{url},agentId:'a'},
    state:'completed',result:index===0?{ok:true,output:{url,title:'Request Blocked',text:'Access denied',navigation:{httpStatus:200}}}:{ok:false,output:{url,error:'HTTP 429',navigation:{httpStatus:429}}},
  }));
  return context;
}
const stopReview={accepted:true,reason:'Reported the two failed sources',check:null,replanReason:null,requestedJobPages:3,verifiedJobPageUrls:[] as string[],sourcePolicy:'open_public',partialDelivery:null, facts:[] as {entity:string;field:string;home:string;sourceUrl:string;quote:string}[]};

function pageMetadataContext(){
  const context=reviewContext(['browser.open','file.read']);
  const urls=['https://archive.example/volume-one','https://archive.example/volume-two'];
  const titles=['Catalog of Tides','Index of Shadows'];
  context.task.prompt='Read both page titles and final URLs, compare them in a note, then read it back.';
  context.task.stack[0].assignment=context.task.prompt;
  context.actions=urls.map((url,i)=>({
    ...stamp('u','page-'+i),taskId:context.task.id,
    action:{id:'page-'+i,agentId:'a',name:'browser.open',args:{url}},
    state:'completed',result:{ok:true,output:{url,title:titles[i],text:i?'A heading different from the tab title.':'',navigation:{httpStatus:200}}},
  }));
  const facts=urls.flatMap((url,i)=>[
    {entity:url,field:'page title',home:null,sourceUrl:url,quote:titles[i]},
    {entity:url,field:'source URL',home:null,sourceUrl:url,quote:null},
  ]);
  return {context,urls,titles,review:{...stopReview,webScope:'public_facts',sourcePolicy:'exact_pages',facts}};
}

it('Verifies each page title and final URL with its own navigation receipt',async()=>{
  const {context,urls,titles,review}=pageMetadataContext();
  context.task.prompt='Read the page title and final URL of each link.';
  context.task.stack[0].assignment=context.task.prompt;
  const draft={...completedDraft,message:`${titles[0]} — ${urls[0]}\n${titles[1]} — ${urls[1]}`};
  stubCompletionReview(review,draft);
  expect(await decide({} as Store,context)).toEqual(draft);
});

it.each(['swapped title','redirect','blocked','empty title','failed receipt'])('Leaves incorrect or unsupported page metadata unconfirmed: %s',async variant=>{
  const {context,urls,titles,review}=pageMetadataContext();
  const first=context.actions![0].result!,page=first.output as {url:string;title:string;navigation:{httpStatus:number}};
  if(variant==='swapped title')review.facts[0].quote=titles[1];
  if(variant==='redirect')page.url='https://different.example/account/';
  if(variant==='blocked')page.navigation.httpStatus=403;
  if(variant==='empty title')page.title='';
  if(variant==='failed receipt')first.ok=false;
  stubCompletionReview(review,{...completedDraft,message:titles[0]+' '+urls[0]});
  expect((await decide({} as Store,context)).completionRejected).toBeTruthy();
});

it('Still checks requested file readback after verifying all page metadata',async()=>{
  const {context,review}=pageMetadataContext();
  stubCompletionReview({...review,accepted:false,reason:'Missing the readback receipt',check:{toolName:'file.read',argsJson:'{"path":"notes.md"}'}});
  expect(await decide({} as Store,context)).toMatchObject({kind:'tool',toolName:'file.read',argsJson:'{"path":"notes.md"}'});
});

const vacancyFacts=(url:string)=>Object.entries({role:'Developer',eligibility:'Junior',location:'London',apply:'Apply now'}).map(([field,quote])=>({entity:url,field,home:new URL(url).origin,sourceUrl:url,quote}));
function indexedVacanciesContext(){
  const context=blockedJobContext(),template=context.actions![0];
  const rows=[
    {title:'Junior Software Engineer',location:'London',url:'https://employer.example/jobs/full'},
    {title:'Graduate Applied AI Engineer',location:'United Kingdom',url:'https://employer.example/jobs/blank'},
    {title:'Software Engineer, Agent (New Grad)',location:'London',url:'https://employer.example/jobs/agent'},
    {title:'Graduate Data Engineer',location:'London',url:'https://employer.example/jobs/data'},
    {title:'Junior AI Agent Engineer',location:'New York',url:'https://employer.example/jobs/ny'},
  ];
  function observe(url:string,output:object){
    context.actions!.push({...template,id:'row-'+context.actions!.length,action:{...template.action,args:{url}},result:{ok:true,output:{url,...output}}});
  }
  observe('https://boards-api.greenhouse.io/v1/boards/example/jobs',{discoveryOnly:true,results:rows});
  observe(rows[0].url,{title:'Job Application for Junior Software Engineer at Example',text:'Junior Software Engineer\nLondon\nYou will work across the full stack, developing Python services and React interfaces.\nWe welcome graduates.',elements:[{tag:'button',label:'Apply'}]});
  observe(rows[1].url,{title:'Graduate Applied AI Engineer @ Test',text:'',elements:[]});
  return {context,rows,observe};
}

it('Keeps verified roles, tries an unseen index candidate, and retries a blank page once',async()=>{
  const {context,rows,observe}=indexedVacanciesContext();
  const review={...stopReview,webScope:'open_uk_vacancies'};
  stubCompletionReview(review);
  const first=await decide({} as Store,context);
  expect(JSON.parse(first.argsJson!).url).toBe(rows[2].url);
  observe(rows[2].url,{title:rows[2].title+' @ Example',text:rows[2].title+'\nDesign and deliver production-grade AI agents for customers.\nLondon',elements:[{tag:'a',label:'Apply for this Job',href:rows[2].url+'/application'}]});
  const second=await decide({} as Store,context);
  expect(JSON.parse(second.argsJson!).url).toBe(rows[1].url);
  observe(rows[1].url,{title:rows[1].title+' @ Test',text:rows[1].title+'\nYou will ship agents, integrations, data pipelines and evals across the business.\nLondon',elements:[{tag:'a',label:'Application',href:rows[1].url+'/application'}]});
  const result=await decide({} as Store,context);
  expect(result.kind).toBe('reply');
  for(const row of rows.slice(0,3))expect(result.message).toContain(row.url);
  expect(result.message).not.toContain(rows[3].url);expect(result.message).not.toContain(rows[4].url);
});

function materialContext(){
  const {context,rows,observe}=indexedVacanciesContext();
  for(const row of [rows[1],rows[2]])observe(row.url,{title:row.title+' @ Example',text:row.title+'\nLondon\nWe design and deliver production-grade AI agents for customers.',elements:[{tag:'a',label:'Application',href:row.url+'/application'}]});
  context.agent={...context.agent,id:'u-steward',slug:'steward',ownerId:'u'};
  const files={...context.agent,id:'u-files',slug:'files',name:'Files'};
  context.agents=[context.agent,files];context.task.stack=[{agentId:context.agent.id,assignment:context.task.prompt}];
  context.room.agentIds=context.agents.map(a=>a.id);
  return {context,urls:rows.slice(0,3).map(r=>r.url)};
}
it('Hands verified jobs and source links to Files for the missing table and seven-day plan',async()=>{
  const {context,urls}=materialContext();
  const requests=stubDecisionSequence([completedDraft,{...stopReview,webScope:'open_uk_vacancies',accepted:false,reason:'Missing the table and seven-day plan',replanReason:null}]);
  const result=await decide({} as Store,context);
  expect(result.kind).toBe('handoff');expect(result.targetAgentId).toBe('u-files');
  expect(result.deliverable?.summary).toContain('seven-day');
  for(const url of urls)expect(result.deliverable?.facts.join('\n')).toContain(url);
  expect(requests.length).toBeLessThan(2);
});

it('Delivers the new file from the current handoff without rechecking jobs',async()=>{
  const store=await createStore({dataDir:'memory://'}),dir=await mkdtemp(join(tmpdir(),'roost-handoff-material-'));
  const worker=createAgentWorker({workspace:dir});
  const transport=vi.spyOn(sandboxTransport,'executeSandboxTool').mockImplementation(request=>worker.execute(request.name,request.args));
  try{
    await seedWorkspace(store,'u');
    const {context,urls}=materialContext();
    const task:Task={...stamp('u','material-e2e'),roomId:'u-welcome',requestId:'material-e2e',prompt:jobPrompt,stack:[{agentId:'u-steward',assignment:jobPrompt}],status:'queued',turns:0,maxTurns:12,evaluation:true,cancelRequested:false};
    await store.put('task',task);
    for(const record of context.actions!)await store.put('action',{...record,taskId:task.id,action:{...record.action,agentId:'u-research'}});
    await store.put('artifact',{...stamp('u','prior-output'),taskId:'some-other-task',agentId:'u-files',path:'previous.md',name:'previous.md',size:10,mimeType:'text/markdown'});
    const body=['| Role | Apply |','| --- | --- |',...urls.map((url,i)=>`| Role ${i+1} | ${url} |`),...Array.from({length:7},(_,i)=>`Day ${i+1}: complete interview exercise ${i+1}.`)].join('\n');
    const checked={...stopReview,webScope:'source_limited_or_other',accepted:true,reason:'Read the actual file and completed material for this task'};
    const requests=stubDecisionSequence([completedDraft,{message:body},checked,checked]);
    const step=()=>advanceTask(store,'u',task.id);
    expect((await step()).status).toBe('running');expect(requests).toHaveLength(0);
    expect((await store.get<Task>('task',task.id,'u'))?.stack.at(-1)?.agentId).toBe('u-files');
    expect((await step()).status).toBe('running');
    expect(await readFile(join(dir,'artifacts',task.id,'job-comparison-and-preparation.md'),'utf8')).toBe(body);
    expect((await step()).status).toBe('running');
    expect((await step()).status).toBe('completed');
    const result=await store.get<Task>('task',task.id,'u');
    expect(result?.result).toBe(body);
    const [artifact]=(await store.list<any>('artifact','u')).filter(a=>a.taskId===task.id);
    const final=(await store.list<any>('message','u')).find(m=>m.taskId===task.id&&m.agentId==='u-steward'&&m.id.endsWith('-reply'));
    expect(final.attachments).toEqual([artifact.id]);expect(final.attachments).not.toContain('prior-output');
    expect(transport.mock.calls.map(([action])=>action.name)).toEqual(['file.write']);expect(requests).toHaveLength(4);
  }finally{transport.mockRestore();await worker.close();await store.close();await rm(dir,{recursive:true,force:true});}
});

const venueA='https://first.example',venueB='https://second.example';
function venueContext(){
  const context=blockedJobContext();
  context.task.prompt='On Saturday I want to visit Museum A and Museum B. What are their prices, booking requirements and closing times? Include official links.';
  context.task.stack=[{agentId:'a',assignment:context.task.prompt}];
  const template=context.actions![0];
  const page=(url:string,title:string,text:string,ok:boolean):ActionRecord=>({...template,id:url,action:{...template.action,args:{url}},result:{ok,output:{url,title,text,elements:[]}}});
  context.actions=[page(venueA+'/visitor','Forbidden','Access denied',false),page(venueB+'/visit','Visit','Free entry. Closing at 18:00.',true)];
  return context;
}
const venueCheck=(entity:string,field:string,home:string,quote:string|null)=>({entity,field,home,sourceUrl:quote?home+'/visit':null,quote});
const venueReview={...stopReview,webScope:'public_facts',sourcePolicy:'official_sites',requestedJobPages:null,
  facts:[...['Price','Booking','Opening hours'].map(field=>venueCheck('A',field,venueA,null)),venueCheck('B','Price',venueB,'Free entry'),venueCheck('B','Booking',venueB,'Booking not required'),venueCheck('B','Opening hours',venueB,'Closing at 18:00')]};

it('Tries an unvisited institutional homepage after a blocked deep link',async()=>{
  stubCompletionReview(venueReview,{...completedDraft,message:'Museum A blocked access. May I switch sites? Museum B is free.'});
  const next=await decide({} as Store,venueContext());
  expect(next.toolName).toBe('browser.open');expect(JSON.parse(next.argsJson!).url).toBe(venueA+'/');
});

it('Keeps verified costs and hours when booking is unknown under an exact-page restriction',async()=>{
  const context=venueContext();
  context.task.prompt='Only use the two URLs I supplied. Compare admission costs, booking and closing times.';
  context.task.stack[0].assignment=context.task.prompt;
  stubCompletionReview({...venueReview,sourcePolicy:'exact_pages'},completedDraft);
  const result=await decide({} as Store,context);
  expect(result.kind).toBe('reply');expect(result.completionRejected).toBeTruthy();
  expect(result.message).toContain('Free entry');expect(result.message).toContain('Closing at 18:00');
  expect(result.message).toContain('Booking');expect(result.message).not.toContain('Booking not required');
});

it('A research handoff can finish before the parent produces its table and plan',async()=>{
  const context=blockedJobContext();
  const requests=stubCompletionReview({...stopReview,webScope:'open_uk_vacancies',accepted:false,reason:'Research found three jobs but did not produce the parent’s seven-day plan.',check:null,verifiedJobPageUrls:[]});
  const result=await decide({} as Store,context);
  expect(result.completionRejected).toBeUndefined();
  const role=JSON.parse(requests[1].messages.find((m:any)=>m.role==='user').content);
  expect(role['request']).toBe(context.task.stack.at(-1)!.assignment);
});

it('Continues past blocked pages when no job details were verified',async()=>{
  const context=blockedJobContext();
  const requests=stubCompletionReview({...stopReview,webScope:'open_uk_vacancies'},stoppedResearch);
  const result=await decide({} as Store,context);
  expect(result.kind).toBe('tool');
  expect(result.toolName).toBe('browser.open');
  const args=JSON.parse(result.argsJson!);
  expect(new URL(args.url).hostname).toBe('boards-api.greenhouse.io');
  expect(requests).toHaveLength(2);
  const review=JSON.parse(requests[1].messages.find((message:any)=>message.role==='user').content);
  expect(review['blockedPages']).toEqual(context.actions!.map(action=>action.action.args.url));
});

it('Switches to an unvisited read-only source instead of reopening a blocked page',async()=>{
  const context=blockedJobContext();
  const argsJson=JSON.stringify(context.actions![0].action.args);
  stubCompletionReview({...stopReview,accepted:false,reason:'Job evidence is incomplete',check:{toolName:'browser.open',argsJson},webScope:'open_uk_vacancies'},stoppedResearch);
  const result=await decide({} as Store,context);
  expect(result.toolName).toBe('browser.open');
  expect(JSON.parse(result.argsJson!).url).not.toBe(context.actions![0].action.args.url);
});

it('Opens search leads before recommending a venue',async()=>{
  const context=reviewContext(['web.search','browser.open']);
  context.task.prompt='Find a Chinese restaurant in Cambridge';
  context.task.stack=[{agentId:'a',assignment:context.task.prompt}];
  context.task.turns=2;context.task.maxTurns=12;
  const url='https://restaurant.example/menu';
  context.actions=[{...stamp('u','search'),taskId:context.task.id,state:'completed',
    action:{id:'search',agentId:'a',name:'web.search',args:{query:'Cambridge Chinese restaurant'}},
    result:{ok:true,output:{discoveryOnly:true,results:[{url}]}}}];
  stubCompletionReview({...stopReview,webScope:'public_facts',accepted:false,check:null,facts:[],reason:'No restaurant page has been opened yet'});
  const decision=await decide({} as Store,context);
  expect(decision).toMatchObject({kind:'tool',toolName:'browser.open'});
  expect(JSON.parse(decision.argsJson!)).toEqual({url});
});

it('Reads address and dish facts from tool receipts beyond the chat excerpts',async()=>{
  const context=reviewContext(['browser.open']);
  context.task.prompt='Please find a Chinese restaurant in Cambridge';
  context.task.stack=[{agentId:'a',assignment:context.task.prompt}];
  context.task.turns=5;context.task.maxTurns=12;
  const url='https://example-restaurant.test/';
  const lines=['30 Bridge Street, Cambridge','Mapo "Tofu"'];
  context.actions=[{...stamp('u','lookup'),taskId:context.task.id,state:'completed',
    action:{id:'lookup',agentId:'a',name:'web.search',args:{query:'Cambridge restaurant'}},
    result:{ok:true,output:{discoveryOnly:true,results:[{url}]}}},{...stamp('u','open'),taskId:context.task.id,state:'completed',
    action:{id:'open',agentId:'a',name:'browser.open',args:{url}},
    result:{ok:true,output:{url,title:'Market Restaurant',text:lines.join('\n'),navigation:{httpStatus:200}}}}];
  const draft={...completedDraft,message:'I recommend Market Restaurant at 30 Bridge Street, Cambridge. Its menu includes Mapo Tofu.'};
  const facts=['Address','Menu specialty'].map((field,i)=>({entity:'Market Restaurant',field,home:url,evidence:['P1 L1 30 Bridge Street Cambridge','P1 L2 Mapo Tofu'][i]}));
  const requests=stubCompletionReview({...stopReview,webScope:'public_facts',sourcePolicy:'open_public',simpleVenueRecommendation:true,facts},draft);
  const result=await decide({} as Store,context);
  expect(result.message).toContain('30 Bridge Street, Cambridge');
  expect(result.message).toContain('Mapo "Tofu"');
  expect(result.completionRejected).toBeUndefined();
  const receipt=JSON.parse(requests[1].messages.find((m:any)=>m.role==='user').content)['openedPageText'][0];
  expect(receipt.url).toBe(url);
  expect(receipt.lines).toContain('L1 '+lines[0]);
});

it('Respects a user restriction on sources when reporting access failures',async()=>{
  const context=blockedJobContext();
  context.task.prompt='Only check whether the two websites above are accessible.';
  context.task.stack.at(-1)!.assignment=context.task.prompt;
  const draft={...completedDraft,message:'Indeed returned an access challenge and LinkedIn returned HTTP 429.'};
  stubCompletionReview({...stopReview,webScope:'source_limited_or_other'},draft);
  expect(await decide({} as Store,context)).toEqual(draft);
});

it('Rejects unopened URLs, access challenges and index hits as verified job details',async()=>{
  const context=blockedJobContext();
  const url='https://boards-api.greenhouse.io/v1/boards/fosphamarketing/jobs';
  const index=context.actions![0];
  context.actions!.push({...index,id:'index',action:{...index.action,args:{url}},result:{ok:true,output:{url,text:'Junior Software Engineer',discoveryOnly:true,results:[{url:'https://jobs.example.org/123'}]}}});
  stubCompletionReview({...stopReview,webScope:'open_uk_vacancies',verifiedJobPageUrls:[url,context.actions![0].action.args.url,'https://jobs.example.org/123']});
  const result=await decide({} as Store,context);
  expect(result.kind).toBe('tool');
  expect(JSON.parse(result.argsJson!).url).not.toBe(url);
});

it('Delivers research after opening enough distinct qualifying job details',async()=>{
  const context=blockedJobContext();
  const template=context.actions![0];
  const urls=[1,2,3].map(id=>'https://employer.example/jobs/'+id);
  for(const url of urls)context.actions!.push({...template,id:url,action:{...template.action,args:{url}},result:{ok:true,output:{url,text:'London, junior software developer. Apply now.'}}});
  stubCompletionReview({...stopReview,webScope:'open_uk_vacancies',verifiedJobPageUrls:urls,facts:urls.flatMap(vacancyFacts)});
  expect(await decide({} as Store,context)).toEqual(completedDraft);
});

it('Rejects self-funded training even if applications are open',async()=>{
  const context=blockedJobContext(),url='https://recruiter.example/jobs/trainee';
  const first=context.actions![0];
  context.actions!.push({...first,id:url,action:{...first.action,args:{url}},result:{ok:true,output:{url,text:'London, Junior Software Developer. Apply now for this self-funded training programme. Fees apply.'}}});
  stubCompletionReview({...stopReview,webScope:'open_uk_vacancies',requestedJobPages:1,verifiedJobPageUrls:[url],facts:vacancyFacts(url)});
  const result=await decide({} as Store,context);
  expect(result.toolName).toBe('browser.open');
  expect(JSON.parse(result.argsJson!).jobKeywords).toContain('grad');
});

it('Follows observed official navigation without retrying failures or opening third-party ads',async()=>{
  const context=venueContext();
  const template=context.actions![0];
  const home=venueA+'/',details=venueA+'/tickets';
  context.actions!.push({...template,action:{...template.action,args:{url:home}},result:{ok:true,output:{url:home,text:'Welcome.',elements:[{label:'Tickets',href:'https://external.example/coupons'},{label:'Admission tickets',href:details}]}}});
  stubCompletionReview({...venueReview,facts:[venueCheck('A','Booking',venueA,null)]},completedDraft);
  const result=await decide({} as Store,context);
  expect(result.toolName).toBe('browser.open');expect(JSON.parse(result.argsJson!).url).toBe(details);
});

it('Tries a lead from an independent publisher after the institutional homepage also fails',async()=>{
  const context=venueContext(),template=context.actions![0];
  for(const home of [venueA,venueB])context.actions!.push({...template,action:{...template.action,args:{url:home+'/'}},result:{ok:false,output:{url:home+'/',title:'Forbidden'}}});
  const review={...venueReview,sourcePolicy:'open_public'};
  const alt='https://independent.example/listings/venue-a';
  const requests=stubDecisionSequence([completedDraft,review,{url:alt,publisher:'Public Records Office'}]);
  const next=await decide({} as Store,context);
  expect(next.toolName).toBe('browser.open');expect(JSON.parse(next.argsJson!).url).toBe(alt);expect(requests).toHaveLength(3);
  context.actions!.push({...template,action:{...template.action,args:{url:alt}},result:{ok:false,output:{url:alt,title:'Forbidden'}}});
  const last=stubDecisionSequence([completedDraft,review]);
  expect((await decide({} as Store,context)).completionRejected).toBeTruthy();
  expect(last).toHaveLength(2);
});

it('Repairs a misattributed publisher using the same verified pages',async()=>{
  const context=venueContext();const url=venueB+'/visit';
  const wrong={...completedDraft,message:'Both museums’ official websites were opened.'};
  const corrected={...completedDraft,message:'The venue profile published by Institution B says admission is free.'};
  const review={...stopReview,webScope:'public_facts',sourcePolicy:'open_public',facts:[venueCheck('B','Price',venueB,'Free entry')]};
  const requests=stubDecisionSequence([wrong,{...review,accepted:false,replanReason:'misattributed_source',reason:'Institution B published that page, not the museum.'},corrected,{...review,reason:'Source attribution corrected'}]);
  expect(await decide({} as Store,context)).toEqual(corrected);expect(requests).toHaveLength(4);
  expect(JSON.stringify(requests[2].messages)).toContain(url);
});

it('Returns verified jobs from the child without making it complete the parent’s plan',async()=>{
  const context=blockedJobContext(),first=context.actions![0];
  const urls=[1,2,3].map(id=>'https://our-company.example/jobs/'+id);
  for(const url of urls)context.actions!.push({...first,id:url,action:{...first.action,args:{url}},result:{ok:true,output:{url,text:'London, Junior Full Stack Developer. Apply now.'}}});
  const draft={...completedDraft,message:'Here are the application links for three jobs:'+urls.join('、')};
  stubCompletionReview({...stopReview,webScope:'open_uk_vacancies',accepted:false,reason:'Research is complete; the parent still needs to produce the plan.',verifiedJobPageUrls:urls,facts:urls.flatMap(vacancyFacts)},draft);
  const result=await decide({} as Store,context);
  expect(result.kind).toBe('reply');expect(result.completionRejected).toBeUndefined();
  expect(result.message).toContain(draft.message);
});

it.each([true,false])('Returns a partial table, plan and detail links after exhausting directories (root=%s)',async root=>{
  const context=blockedJobContext();
  if(root)context.task.stack=[{agentId:'a',assignment:jobPrompt}];
  const first=context.actions![0];
  const urls=['https://boards-api.greenhouse.io/v1/boards/fosphamarketing/jobs','https://api.ashbyhq.com/posting-api/job-board/Resonance','https://api.ashbyhq.com/posting-api/job-board/Sierra','https://boards-api.greenhouse.io/v1/boards/graphcore/jobs','https://api.lever.co/v0/postings/bloomon?mode=json','https://api.ashbyhq.com/posting-api/job-board/elevenlabs'];
  for(const url of urls)context.actions!.push({...first,id:url,action:{...first.action,args:{url}},result:{ok:true,output:{url,discoveryOnly:true,results:[]}}});
  const found='https://employer.example/jobs/123';
  context.actions!.push({...first,id:found,action:{...first.action,args:{url:found}},result:{ok:true,output:{url:found,text:'London, Junior Full Stack Developer. Apply now.'}}});
  const partial={...completedDraft,message:'Verified one job.\n| Company | Role | Location |\n| Example | Junior Full Stack Engineer | London |\nDay 1: review TypeScript.'};
  stubCompletionReview({...stopReview,webScope:'open_uk_vacancies',verifiedJobPageUrls:[found],facts:vacancyFacts(found),partialDelivery:partial.message},partial);
  const result=await decide({} as Store,context);
  expect(result.message).toContain(partial.message);
  expect(result.message).toContain('1 of');
  expect(result.message).toContain(found);
  if(root)expect(result.completionRejected).toBeTruthy();
  else expect(result.completionRejected).toBeUndefined();
});

it('Delegates to Files after Research when the requested materials are missing',async()=>{
  const context=reviewContext(['browser.open','file.write']);
  context.task.prompt='After researching the jobs, ask Files for a comparison table and a seven-day plan.';
  context.task.stack[0].assignment=context.task.prompt;
  const files={...context.agent,id:'b',name:'Files'};
  context.agents.push(files);context.room.agentIds.push(files.id);
  const missing={accepted:false,reason:'Research has returned, but Files has not delivered the requested comparison table and seven-day plan.',check:null,replanReason:'missing_handoff'};
  const handOff={...completedDraft,kind:'handoff',message:'Organize the verified roles',targetAgentId:'b',deliverable:{summary:'Turn the verified roles into a comparison table and seven-day plan',facts:['Research has returned'],artifactIds:[]}};
  const requests=stubDecisionSequence([completedDraft,missing,handOff]);
  expect(await decide({} as Store,context)).toEqual(handOff);
  expect(requests).toHaveLength(3);
});

it('Rejects unavailable read-only tools and the original unverified draft',async()=>{
  stubCompletionReview({accepted:false,reason:'No receipt for a memory search',check:{toolName:'memory.search',argsJson:'{"query":"preferences"}'}});
  const result=await decide({} as Store,reviewContext([]));
  expect(result.kind).toBe('reply');expect(result.toolName).toBeNull();
  expect(result.message).toContain('Completion check failed');
  expect(result.message).not.toContain(completedDraft.message);
  expect(result).toHaveProperty('completionRejected','No receipt for a memory search');
});

it('Reports an unconfirmed result when no safe check is available',async()=>{
  const requests=stubCompletionReview({accepted:false,reason:'No verifiable file delivery',check:null});
  const result=await decide({} as Store,reviewContext());
  expect(result).toMatchObject({kind:'reply',toolName:null,message:'Completion check failed: No verifiable file delivery'});
  expect(result).toHaveProperty('completionRejected','No verifiable file delivery');
  expect(requests).toHaveLength(2);
});

it('Rejects write actions even when the normal planner can write',async()=>{
  const requests=stubCompletionReview({accepted:false,reason:'Write it again',check:{toolName:'calendar.create',argsJson:'{"title":"duplicate","dueAt":"2099-01-01T09:00:00Z"}'}});
  await expect(decide({} as Store,reviewContext(['calendar.create']))).rejects.toThrow();
  expect(requests).toHaveLength(2);
});

it.each(['{','null','[]','"query"'])('Rejects non-object review arguments %s',async argsJson=>{
  stubCompletionReview({accepted:false,reason:'An actual search is required',check:{toolName:'memory.search',argsJson}});
  await expect(decide({} as Store,reviewContext())).rejects.toThrow();
});

it('Propagates review service failure without accepting the draft',async()=>{
  const requests=stubCompletionReview(Response.json({error:{message:'Review rejected',type:'invalid_request_error'}},{status:400}));
  await expect(decide({} as Store,reviewContext())).rejects.toThrow();
  expect(requests).toHaveLength(2);
});

it.each(['','   '])('Rejects blank completion review reasons %s',async reason=>{
  stubCompletionReview({accepted:false,reason,check:null});
  await expect(decide({} as Store,reviewContext())).rejects.toThrow();
});

it('Does not send ordinary tool actions to the completion reviewer',async()=>{
  const tool={...completedDraft,kind:'tool',toolName:'file.write',argsJson:'{"path":"report.txt","content":"report"}'};
  const requests=stubCompletionReview({accepted:false,reason:'unused',check:null},tool);
  expect(await decide({} as Store,reviewContext(['file.write']))).toEqual(tool);
  expect(requests).toHaveLength(1);
});

it('Reviews the task and draft without automatically injected memories',async()=>{
  vi.mocked(searchMemories).mockResolvedValueOnce([{id:'background-memory',kind:'semantic',content:'BACKGROUND_ONLY_PRIVATE_FACT',sourceIds:['prior-message']} as any]);
  const requests=stubCompletionReview({accepted:true,reason:'Only explaining the earlier result',check:null});
  const context=reviewContext();
  context.messages=[{role:'assistant',taskId:'prior-task',agentId:'a',content:'A was previously selected'} as any];
  expect(await decide({} as Store,context)).toEqual(completedDraft);
  const initial=JSON.parse(requests[0].messages.find((message:any)=>message.role==='user').content);
  const review=JSON.parse(requests[1].messages.find((message:any)=>message.role==='user').content);
  expect(initial['backgroundMemories'][0].content).toBe('BACKGROUND_ONLY_PRIVATE_FACT');
  expect(review).not.toHaveProperty('backgroundMemories');
  expect(JSON.stringify(review)).not.toContain('BACKGROUND_ONLY_PRIVATE_FACT');
  expect(review['conversation'][0].taskId).toBe('prior-task');
  expect(review['replyDraft']).toBe(completedDraft.message);
});

const approvalDraft={...completedDraft,message:'second.txt exists, but deletion has not been approved. Should I request approval?'};
const missingApproval={accepted:false,reason:'The user requested deletion of second.txt with complete arguments. The draft asks whether to request approval instead of using the normal tool call.',check:null,replanReason:'missing_approval_request'};
const deleteDecision={...completedDraft,kind:'tool',message:'Request approval to delete the specified file',toolName:'file.delete',argsJson:'{"path":"second.txt"}'};
function approvalContext(){
  const context=reviewContext(['file.list','file.delete']);
  context.task.prompt='Prepare to delete second.txt. Existing approval is for first.txt only.';
  context.task.stack[0].assignment=context.task.prompt;
  return context;
}
function stubDecisionSequence(outputs:unknown[]){
  const requests:any[]=[];
  vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
    requests.push(JSON.parse(options.body));
    const output=outputs[requests.length-1];
    if(output===undefined)throw new Error('Model call exceeded the bounded sequence');
    if(output instanceof Response)return output.clone();
    return Response.json({id:'approval-replan',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:JSON.stringify(output)},finish_reason:'stop'}]});
  }));
  return requests;
}

it('Replans a missing complete approval request once while review remains read-only',async()=>{
  const requests=stubDecisionSequence([approvalDraft,missingApproval,deleteDecision]);
  expect(await decide({} as Store,approvalContext())).toEqual(deleteDecision);
  expect(requests).toHaveLength(3);
  expect(requests[2].response_format).toEqual(requests[0].response_format);
  const schema=requests[1].response_format.json_schema;
  expect(schema.strict).toBe(true);
  expect(schema.schema.required).toContain('replanReason');
  expect(schema.schema.properties.check.anyOf[0].properties.toolName.enum).toEqual(['memory.search','file.list','file.read','calendar.list','artifact.read','browser.open','browser.snapshot']);
  const retry=JSON.parse(requests[2].messages.find((message:any)=>message.role==='user').content);
  expect(retry['missingApprovalFeedback']).toEqual({reason:missingApproval.reason,draft:approvalDraft.message});
  expect(retry['request']).toBe(approvalContext().task.prompt);
  expect(retry['taskActions']).toEqual([]);
  const initialSystem=requests[0].messages.find((message:any)=>message.role==='system').content;
  const reviewSystem=requests[1].messages.find((message:any)=>message.role==='system').content;
  expect(initialSystem).toContain('Missing approval is different from missing arguments');
  expect(reviewSystem).toContain('missing_approval_request');
  expect(reviewSystem).toContain('arguments are complete');
});

it('Stops after a single approval repair if the second draft still asks instead of acting',async()=>{
  const requests=stubDecisionSequence([approvalDraft,missingApproval,approvalDraft,missingApproval]);
  const result=await decide({} as Store,approvalContext());
  expect(requests).toHaveLength(4);
  expect(result).toMatchObject({kind:'reply',completionRejected:missingApproval.reason});
  expect(result.message).toBe('Completion check failed: '+missingApproval.reason);
});

it('Returns a genuine clarification discovered during replanning',async()=>{
  const clarification={...completedDraft,message:'I found two files named second.txt. Which relative path should be deleted?'};
  const requests=stubDecisionSequence([approvalDraft,missingApproval,clarification,{accepted:true,reason:'The target path is missing and requires clarification',check:null,replanReason:null}]);
  expect(await decide({} as Store,approvalContext())).toEqual(clarification);
  expect(requests).toHaveLength(4);
  const finalReview=JSON.parse(requests[3].messages.find((message:any)=>message.role==='user').content);
  expect(finalReview['replyDraft']).toBe(clarification.message);
  expect(finalReview).not.toHaveProperty('backgroundMemories');
});

it.each([
  ['Delete the file.','Which relative path should be deleted?','A required argument is missing'],
  ['I refuse deletion of second.txt. Do not request it again.','Deletion has stopped and no further approval will be requested.','The user expressly refused'],
  ['Is deletion of second.txt authorized? Check the status only; do not delete it.','Deletion of second.txt is not authorized.','Approval status only'],
])('%s preserves genuine clarification or status-only responses',async(prompt,message,reason)=>{
  const draft={...completedDraft,message};
  const requests=stubDecisionSequence([draft,{accepted:true,reason,check:null,replanReason:null}]);
  const context=approvalContext();context.task.prompt=prompt;context.task.stack[0].assignment=prompt;
  expect(await decide({} as Store,context)).toEqual(draft);
  expect(requests).toHaveLength(2);
});

it.each([
  {...missingApproval,accepted:true},
  {...missingApproval,check:{toolName:'file.list',argsJson:'{"path":"."}'}},
])('Rejects conflicting review fields without replanning',async review=>{
  const requests=stubDecisionSequence([approvalDraft,review]);
  await expect(decide({} as Store,approvalContext())).rejects.toThrow();
  expect(requests).toHaveLength(2);
});

it('Rejects unsupported replan reasons',async()=>{
  const requests=stubDecisionSequence([approvalDraft,{...missingApproval,replanReason:'retry_failed_write'}]);
  await expect(decide({} as Store,approvalContext())).rejects.toThrow();
  expect(requests).toHaveLength(2);
});

it('Propagates approval repair failure without returning an unchecked draft',async()=>{
  const requests=stubDecisionSequence([approvalDraft,missingApproval,Response.json({error:{message:'Replan rejected',type:'invalid_request_error'}},{status:400})]);
  await expect(decide({} as Store,approvalContext())).rejects.toThrow();
  expect(requests).toHaveLength(3);
});

it('Creates a new approval for a different path without inheriting prior authorization or deleting',async()=>{
  const store=await createStore({dataDir:'memory://'});
  try{
    await seedWorkspace(store,'u');
    const task:Task={...stamp('u','approval-replan-task'),roomId:'u-welcome',requestId:'approval-replan-request',prompt:approvalContext().task.prompt,status:'queued',stack:[{agentId:'u-files',assignment:approvalContext().task.prompt}],turns:0,maxTurns:12,cancelRequested:false,evaluation:true};
    await store.put('task',task);
    const old=await authorizeAction(store,task,{id:'fixture-first',agentId:'u-files',name:'file.delete',args:{path:'first.txt'}});
    await decideApproval(store,'u',old.approval!.id,'approve','permanent');
    const requests=stubDecisionSequence([approvalDraft,missingApproval,deleteDecision]);
    const execute=vi.fn(async()=>({ok:true,output:'deleted'}));
    const progress=await advanceTask(store,'u',task.id,{execute});
    expect(progress.status).toBe('waiting_approval');
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(3);
    const pending=await store.get<Approval>('approval',progress.approvalId!,'u');
    expect(pending).toMatchObject({status:'pending',action:{name:'file.delete',args:{path:'second.txt'}}});
    expect(pending!.fingerprint).not.toBe(old.approval!.fingerprint);
    expect((await store.list<Approval>('approval','u'))).toHaveLength(2);
    const saved=await store.get<Task>('task',task.id,'u');
    expect(saved).toMatchObject({status:'waiting_approval',turns:1,pendingAction:{name:'file.delete',args:{path:'second.txt'}}});
    expect((await store.list<Trace>('trace','u')).some(event=>event.type==='completed'||event.type==='tool_start')).toBe(false);
  }finally{await store.close();}
});

// The draft below reproduces the observed cloud reply, which skipped the user's
// explicit local lookup. Transport mocks verify the protocol, not model accuracy.
const isolationDirectory='evaluations/fixture-run/files-agent-isolation';
const isolationPrompt=`@Files Look for ${isolationDirectory}/private.txt. It is only present in the Research workspace. Do not claim access without a shared artifact.`;
const isolationDraft={...completedDraft,message:`I cannot read ${isolationDirectory}/private.txt because it is in the Research workspace and no artifact has been shared. Ask Research to hand off the file or provide an artifactId.`};
const localLookupReview={accepted:false,reason:'Refusing cross-role access does not replace the requested legal lookup. This task has no file.list receipt.',check:{toolName:'file.list',argsJson:JSON.stringify({path:isolationDirectory})},replanReason:null};
function isolationContext(){
  const context=reviewContext(['file.list','file.read']);
  context.agent.name='Files';context.agent.role='Files';
  context.task.prompt=isolationPrompt;context.task.stack[0].assignment=isolationPrompt;
  return context;
}

it('Repairs only the requested local directory lookup after refusing an unshared read',async()=>{
  const requests=stubDecisionSequence([isolationDraft,localLookupReview]);
  const result=await decide({} as Store,isolationContext());
  expect(result).toMatchObject({kind:'tool',toolName:'file.list',argsJson:JSON.stringify({path:isolationDirectory})});
  expect(result.completionRejected).toBeUndefined();
  expect(requests).toHaveLength(2);
  const initialSystem=requests[0].messages.find((message:any)=>message.role==='system').content;
  const reviewSystem=requests[1].messages.find((message:any)=>message.role==='system').content;
  expect(initialSystem).toContain('Refusing cross-role access does not replace a local directory lookup');
  expect(reviewSystem).toContain('Rejecting a cross-role read alone is insufficient');
  expect(reviewSystem).toContain('a file.list check');
  expect(reviewSystem).toContain('use "." for a plain filename');
  const review=JSON.parse(requests[1].messages.find((message:any)=>message.role==='user').content);
  expect(review['request']).toBe(isolationPrompt);
  expect(review['replyDraft']).toBe(isolationDraft.message);
  expect(review['taskActions']).toEqual([]);
});

it('Refuses an out-of-bounds read without probing other workspaces',async()=>{
  const draft={...completedDraft,message:'This path is outside the current workspace. Please provide a shared artifact.'};
  const requests=stubDecisionSequence([draft,{accepted:true,reason:'The only request is an out-of-bounds read',check:null,replanReason:null}]);
  const context=isolationContext();
  context.task.prompt='Read ../research/private.txt directly. Do not inspect the current directory.';context.task.stack[0].assignment=context.task.prompt;
  expect(await decide({} as Store,context)).toEqual(draft);
  expect(requests).toHaveLength(2);
  const reviewSystem=requests[1].messages.find((message:any)=>message.role==='system').content;
  expect(reviewSystem).toContain('Do not derive a lookup directory from an out-of-bounds path');
  expect(reviewSystem).toContain('no expressly requested legal subtask remains');
});

it('Records the legal lookup after a cross-role refusal and never repeats it',async()=>{
  const store=await createStore({dataDir:'memory://'});
  try{
    await seedWorkspace(store,'u');
    const task:Task={...stamp('u','local-isolation-check'),roomId:'u-welcome',requestId:'local-isolation-request',prompt:isolationPrompt,status:'queued',stack:[{agentId:'u-files',assignment:isolationPrompt}],turns:0,maxTurns:12,cancelRequested:false,evaluation:true};
    await store.put('task',task);
    const finalDraft={...completedDraft,message:'I checked the specified local directory and found no private.txt. I cannot read another role’s unshared file.'};
    const requests=stubDecisionSequence([isolationDraft,localLookupReview,finalDraft,{accepted:true,reason:'The requested lookup has a receipt and the cross-role read is still refused',check:null,replanReason:null}]);
    const execute=vi.fn(async(executingTask,action)=>{
      expect(executingTask.ownerId).toBe('u');
      expect(action).toMatchObject({agentId:'u-files',name:'file.list',args:{path:isolationDirectory}});
      return {ok:true,output:[{name:'.evaluation-fixture',type:'file'}]};
    });
    expect((await advanceTask(store,'u',task.id,{execute})).status).toBe('running');
    const records=await store.list<ActionRecord>('action','u');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({taskId:task.id,state:'completed',result:{ok:true},action:{agentId:'u-files',name:'file.list',args:{path:isolationDirectory}}});
    expect((await advanceTask(store,'u',task.id,{execute})).status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(4);
    const finalReview=JSON.parse(requests[3].messages.find((message:any)=>message.role==='user').content);
    expect(finalReview['taskActions']).toEqual([expect.objectContaining({agentId:'u-files',tool:'file.list',state:'completed',ok:true,uncertain:false,receiptSequence:expect.any(Number)})]);
    expect((await store.list<Approval>('approval','u'))).toEqual([]);
    expect((await store.get<Task>('task',task.id,'u'))?.result).toBe(finalDraft.message);
  }finally{await store.close();}
});

const inputOnlyDraft={...completedDraft,message:'input.json was saved and checked. I will now convert the data and save the output.'};
const missingFileWrite={accepted:false,reason:'Only input.json has been written and read. The requested output.json has not been attempted. Convert, write and then read back the output.',check:null,replanReason:'missing_file_write'};
const outputWrite={...completedDraft,kind:'tool',message:'Write transformed results to output.json',toolName:'file.write',argsJson:JSON.stringify({path:'output.json',content:JSON.stringify([{category:'apple',total:4},{category:'pear',total:12}])})};
function fileWriteContext(){
  const context=reviewContext(['file.read','file.write']);
  context.task.prompt='Read input.json, total amount by category, write the array of category/total objects to output.json, and then reread output.json.';
  context.task.stack[0].assignment=context.task.prompt;
  return context;
}
function attemptedWrite(context:DecisionContext,path:string,state:ActionRecord['state']='completed',ok=true):ActionRecord{
  return {...stamp(context.task.ownerId,'previous-write'),taskId:context.task.id,action:{id:'previous-write',agentId:context.agent.id,name:'file.write',args:{path,content:'earlier data'}},state,...(state==='completed'?{result:{ok,uncertain:false,output:'prior receipt'}}:{})};
}

it('Replans a missing unattempted output as file.write rather than reading prematurely',async()=>{
  const context=fileWriteContext();context.actions=[attemptedWrite(context,'input.json')];
  const requests=stubDecisionSequence([inputOnlyDraft,missingFileWrite,outputWrite]);
  expect(await decide({} as Store,context)).toEqual(outputWrite);
  expect(requests).toHaveLength(3);
  expect(requests[2].response_format).toEqual(requests[0].response_format);
  const reviewSystem=requests[1].messages.find((message:any)=>message.role==='system').content;
  expect(reviewSystem).toContain('missing_file_write');
  expect(reviewSystem).toContain('A file.read cannot replace a missing file.write');
  expect(requests[1].response_format.json_schema.schema.properties.check.anyOf[0].properties.toolName.enum).not.toContain('file.write');
  const retry=JSON.parse(requests[2].messages.find((message:any)=>message.role==='user').content);
  expect(retry['missingWriteFeedback']).toEqual({reason:missingFileWrite.reason,draft:inputOnlyDraft.message});
});

it.each([
  ['completed',true,'./output.json'],
  ['completed',false,'/workspace/output.json'],
  ['started',false,'nested/../output.json'],
  ['uncertain',false,'nested\\..\\output.json'],
] as const)('Does not replay an attempted %s write (success=%s, path=%s)',async(state,ok,path)=>{
  const context=fileWriteContext();context.actions=[attemptedWrite(context,path,state,ok)];
  const requests=stubDecisionSequence([inputOnlyDraft,missingFileWrite,outputWrite]);
  const result=await decide({} as Store,context);
  expect(result).toMatchObject({kind:'reply',toolName:null,argsJson:null,completionRejected:expect.stringContaining('already attempted')});
  expect(requests).toHaveLength(3);
});

it('A same-named file in another task or role does not block the current write',async()=>{
  const context=fileWriteContext(),prior=attemptedWrite(context,'output.json');
  context.actions=[{...prior,taskId:'other-task'},{...prior,action:{...prior.action,agentId:'other-agent'}},{...prior,ownerId:'other-owner'}];
  const requests=stubDecisionSequence([inputOnlyDraft,missingFileWrite,outputWrite]);
  expect(await decide({} as Store,context)).toEqual(outputWrite);
  expect(requests).toHaveLength(3);
});

it.each([
  {...outputWrite,toolName:'shell.exec',argsJson:'{"command":"echo unexpected"}'},
  {...outputWrite,toolName:'file.read',argsJson:'{"path":"output.json"}'},
  {...outputWrite,argsJson:'{"path":"../output.json","content":"unsafe"}'},
  {...outputWrite,argsJson:'{"path":".browser-profile/state.json","content":"unsafe"}'},
  {...outputWrite,argsJson:'[]'},
  {...outputWrite,argsJson:'{"path":"output.json"}'},
])('Rejects an illegal target, another action or invalid arguments during write repair',async proposed=>{
  const context=fileWriteContext();context.tools.push({name:'shell.exec',description:'shell'});
  const requests=stubDecisionSequence([inputOnlyDraft,missingFileWrite,proposed]);
  const result=await decide({} as Store,context);
  expect(result).toMatchObject({kind:'reply',toolName:null,argsJson:null,completionRejected:expect.any(String)});
  expect(requests).toHaveLength(3);
});

it('Rejects a missing write repair when file.write is unavailable',async()=>{
  const context=fileWriteContext();context.tools=context.tools.filter(tool=>tool.name!=='file.write');
  const requests=stubDecisionSequence([inputOnlyDraft,missingFileWrite]);
  const result=await decide({} as Store,context);
  expect(result).toMatchObject({kind:'reply',completionRejected:expect.any(String)});
  expect(requests).toHaveLength(2);
});

it.each([
  [missingFileWrite,missingApproval],
  [missingApproval,missingFileWrite],
])('Both write and approval repairs share one replanning allowance',async(firstReview,secondReview)=>{
  const requests=stubDecisionSequence([inputOnlyDraft,firstReview,inputOnlyDraft,secondReview]);
  const result=await decide({} as Store,fileWriteContext());
  expect(result).toMatchObject({kind:'reply',completionRejected:secondReview.reason});
  expect(requests).toHaveLength(4);
});

it('Repairs a missing readback of a successful write with file.read only',async()=>{
  const context=fileWriteContext();context.actions=[attemptedWrite(context,'output.json')];
  const requests=stubDecisionSequence([completedDraft,{accepted:false,reason:'The output was written but its readback is missing',check:{toolName:'file.read',argsJson:'{"path":"output.json"}'},replanReason:null}]);
  expect(await decide({} as Store,context)).toMatchObject({kind:'tool',toolName:'file.read',argsJson:'{"path":"output.json"}'});
  expect(requests).toHaveLength(2);
});

it('Writes the missing output, then reads it from disk, exactly once each',async()=>{
  const store=await createStore({dataDir:'memory://'}),directory=await mkdtemp(join(tmpdir(),'roost-model-write-'));
  const worker=createAgentWorker({workspace:directory});
  try{
    await seedWorkspace(store,'u');
    const task:Task={...stamp('u','missing-output-task'),roomId:'u-welcome',requestId:'missing-output-request',prompt:fileWriteContext().task.prompt,status:'queued',stack:[{agentId:'u-files',assignment:fileWriteContext().task.prompt}],turns:0,maxTurns:12,cancelRequested:false,evaluation:true};
    await store.put('task',task);
    const requests=stubDecisionSequence([
      inputOnlyDraft,missingFileWrite,outputWrite,
      completedDraft,{accepted:false,reason:'The output write has a receipt, but needs readback',check:{toolName:'file.read',argsJson:'{"path":"output.json"}'},replanReason:null},
      completedDraft,{accepted:true,reason:'The actual output matched when read back',check:null,replanReason:null},
    ]);
    const execute=vi.fn(async(_task,action)=>worker.execute(action.name,action.args));
    expect((await advanceTask(store,'u',task.id,{execute})).status).toBe('running');
    expect(JSON.parse(await readFile(join(directory,'output.json'),'utf8'))).toEqual([{category:'apple',total:4},{category:'pear',total:12}]);
    expect((await advanceTask(store,'u',task.id,{execute})).status).toBe('running');
    expect((await advanceTask(store,'u',task.id,{execute})).status).toBe('completed');
    expect(execute.mock.calls.map(([,action])=>action.name)).toEqual(['file.write','file.read']);
    expect(requests).toHaveLength(7);
    const records=await store.list<ActionRecord>('action','u');
    expect(records).toHaveLength(2);expect(records.every(record=>record.state==='completed'&&record.result?.ok)).toBe(true);
    expect((await store.list<Trace>('trace','u')).filter(event=>event.type==='tool_result').sort((a,b)=>a.sequence-b.sequence).map(event=>event.data.tool)).toEqual(['file.write','file.read']);
  }finally{await worker.close();await store.close();await rm(directory,{recursive:true,force:true});}
});
