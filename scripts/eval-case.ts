import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getStore } from '../lib/store';
import { OWNER,dataDir } from '../lib/config';
import { digest } from '../lib/permissions';
import { liveCases,prepareLiveCase,scoreLiveCase } from '../lib/evaluation';
import { runLiveCase } from '../lib/live-evaluation';
import { redisClient } from '../lib/coordination';

const caseId=process.argv[2];
const original=liveCases.find(item=>item.id===caseId);
if(!original)throw new Error('Specify a golden-set case ID, such as route-calendar or files-write-note');
const runId=process.argv[3]||'case-'+randomUUID();
if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(runId))throw new Error('Use only letters, numbers, hyphens and underscores in the run ID');
const item=prepareLiveCase(original,runId,'eval-'+digest({ownerId:OWNER,runId}).slice(0,28));
const store=await getStore();
try{
  const evidence=await runLiveCase(store,OWNER,item);const result=scoreLiveCase(item,evidence);
  const dir=path.join(dataDir(),'evaluations');await mkdir(dir,{recursive:true});
  const file=path.join(dir,runId+'-'+caseId+'.json');
  await writeFile(file,JSON.stringify({runId,caseId,result,evidence},null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({runId,caseId,taskId:evidence.task.id,status:evidence.task.status,...result,file}));
  if(!result.passed)process.exitCode=1;
}finally{await store.close();await redisClient()?.quit().catch(()=>{});}
