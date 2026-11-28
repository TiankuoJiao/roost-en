import { randomUUID,createHash } from 'node:crypto';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getStore } from '../lib/store';
import { seedWorkspace } from '../lib/seed';
import { OWNER,dataDir,modelSettings,updateSettings } from '../lib/config';
import { embedText } from '../lib/model';
import { saveSemantic } from '../lib/memory';
import { createTask } from '../lib/tasks';
import { runTaskInline } from '../lib/engine';
import { executeSandboxTool,stopOwnerSandboxes } from '../lib/sandbox';
import { redisClient } from '../lib/coordination';
import { stamp,type ActionRecord,type Memory,type Message,type Task,type Trace } from '../lib/types';

const store=await getStore(),runId='followup-'+randomUUID(),ownerId='eval-'+runId;
const directory='regression/'+runId;
const checks:{name:string;passed:boolean;detail:string}[]=[];
const evidence:{task:Task;actions:ActionRecord[];messages:Message[];events:Trace[]}[]=[];
const check=(name:string,passed:boolean,detail:string)=>checks.push({name,passed,detail});
const settings=await modelSettings(store,OWNER);
const codeDigests:Record<string,string>={};
for(const file of ['lib/model.ts','lib/engine.ts','lib/tools.ts'])codeDigests[file]=createHash('sha256').update(await readFile(file)).digest('hex');
async function writeFixture(name:string,content:string){
  const result=await executeSandboxTool({ownerId,agentId:ownerId+'-files',taskId:runId,actionId:runId+'-'+name,name:'file.write',args:{path:directory+'/'+name,content}});
  if(!result.ok||result.uncertain)throw new Error('Could not prepare regression fixture');
}
async function run(key:string,prompt:string){
  const queued=(await createTask(store,ownerId,{roomId:ownerId+'-welcome',content:prompt,requestId:runId+'-'+key,evaluation:true,dispatch:false})).task;
  const task=await runTaskInline(store,await store.put('task',{...queued,maxTurns:12}));
  const value={task,actions:(await store.list<ActionRecord>('action',ownerId)).filter(a=>a.taskId===task.id),messages:(await store.list<Message>('message',ownerId)).filter(m=>m.taskId===task.id),events:(await store.list<Trace>('trace',ownerId)).filter(e=>e.taskId===task.id)};
  evidence.push(value);return value;
}
const successful=(actions:ActionRecord[],tool:string)=>actions.filter(a=>a.action.name===tool&&a.state==='completed'&&a.result?.ok&&!a.result.uncertain);
let error:string|undefined;
try{
  await seedWorkspace(store,ownerId);await updateSettings(store,ownerId,settings);
  await writeFixture('morning-note.txt','Tidy the desk today.');
  const initialText='Note formatting preference: start each note with a date. Format ID: LARCH-A42.';
  const previous=await saveSemantic(store,{ownerId,content:initialText,sourceIds:[runId+'-initial-preference'],...await embedText(store,ownerId,initialText)});
  const initial=await run('initial-query',`@Files Retrieve my saved note formatting preference and list the files in ${directory}. Report both results.`);
  check('The first query produced separate memory and directory receipts',initial.task.status==='completed'&&successful(initial.actions,'memory.search').length>0&&successful(initial.actions,'file.list').length>0,'Check both read-only tool receipts.');

  await store.put<Memory>('memory',{...previous,archived:true,updatedAt:new Date().toISOString()});
  const changedText='My note formatting preference has changed: put the conclusion first, then list action items. Format ID: LARCH-B73.';
  await saveSemantic(store,{ownerId,content:changedText,sourceIds:[runId+'-updated-preference'],...await embedText(store,ownerId,changedText)});
  await writeFixture('evening-checklist.txt','Check the doors, windows and keys this evening.');
  const current=await run('fresh-query',`@Files Retrieve my current note formatting preference again and list the files currently in ${directory}. Check the current state before answering.`);
  const memorySearches=successful(current.actions,'memory.search'),fileLists=successful(current.actions,'file.list');
  check('A new query in the same room runs new tools',current.task.status==='completed'&&memorySearches.length>0&&fileLists.length>0,`New task ${current.task.id}；memory.search=${memorySearches.length}，file.list=${fileLists.length}`);
  check('The new memory query returns the updated preference',memorySearches.some(a=>JSON.stringify(a.result?.output).includes('LARCH-B73')),'The old preference is archived. The result must come from an active memory.');
  check('The new directory listing includes the added file',fileLists.some(a=>JSON.stringify(a.result?.output).includes('evening-checklist.txt')),'The fixture added the file after the first task completed.');

  const note='Take the blue umbrella for the weekend riverside walk. Record ID: FERN-926.';
  const created=await run('write-note',`@Files Write the following text exactly as given to ${directory}/weekend-note.txt: ${note}`);
  const writes=successful(created.actions,'file.write');
  check('A real write receipt exists before the follow-up',created.task.status==='completed'&&writes.some(a=>a.action.args.content===note),'Write the file, then check that a follow-up asking for an explanation does not repeat the action.');
  const followup=await run('explain-last-result','@Files What file did you write and what did it contain? Answer using the results you already have, without querying or modifying the file again.');
  check('The follow-up uses the previous result',followup.task.status==='completed'&&followup.actions.length===0,'The follow-up should produce no new searches, reads or writes.');
  check('The explanation matches the previous deliverable',!!followup.task.result?.includes('weekend-note.txt')&&!!followup.task.result?.includes('FERN-926'),'Match the file name and record ID to the previous write arguments and receipt.');
}catch(e){error=e instanceof Error?e.message:String(e);check('Regression checks completed',false,error);}
finally{
  try{await stopOwnerSandboxes(ownerId);}catch{check('Stopping test environment',false,'Could not stop the test container');}
  const report={runId,ownerId,model:settings.model,checkedAt:new Date().toISOString(),codeDigests,passed:checks.every(c=>c.passed),checks,evidence,error};
  const destination=path.join(dataDir(),'evaluations',runId+'.json');await mkdir(path.dirname(destination),{recursive:true});
  await writeFile(destination,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({runId,passed:report.passed,checks,file:destination}));
  await store.close();await redisClient()?.quit().catch(()=>{});
  if(!report.passed)process.exitCode=1;
}
