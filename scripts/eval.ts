import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getStore } from '../lib/store';
import { redisClient } from '../lib/coordination';
import { runContractEvaluation, type DetailedEvaluationResult } from '../lib/evaluation';

async function saveReport(result:DetailedEvaluationResult){
  const directory=path.resolve(process.env.ROOST_DATA_DIR||'.data','evaluations');
  await mkdir(directory,{recursive:true});const file=path.join(directory,result.id+'.json');
  await writeFile(file,JSON.stringify(result,null,2)+'\n',{encoding:'utf8',mode:0o600});return file;
}

async function liveViaApi():Promise<DetailedEvaluationResult> {
  const base=(process.env.ROOST_BASE_URL||'http://127.0.0.1:3101').replace(/\/$/,'');
  const url=new URL(base);
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password)throw new Error('ROOST_BASE_URL must be an HTTP(S) URL without embedded credentials');
  let cookie=process.env.ROOST_SESSION_COOKIE||'';
  if(!cookie&&process.env.ROOST_ACCESS_PASSWORD){
    const login=await fetch(base+'/api/auth',{method:'POST',headers:{'Content-Type':'application/json',Origin:url.origin},body:JSON.stringify({password:process.env.ROOST_ACCESS_PASSWORD}),signal:AbortSignal.timeout(15000),redirect:'error'});
    if(!login.ok)throw new Error('Could not sign in. Check the access password.');
    cookie=login.headers.get('set-cookie')?.split(';')[0]??'';
  }
  if(!cookie&&process.env.ROOST_DEV_NO_AUTH!=='1')throw new Error('Live evaluations need ROOST_ACCESS_PASSWORD or ROOST_SESSION_COOKIE. You can also start one from the Evaluations page.');
  const headers:Record<string,string>={'Content-Type':'application/json',Origin:url.origin};if(cookie)headers.Cookie=cookie;
  const resumeIndex=process.argv.indexOf('--resume');const resumeId=resumeIndex>=0?process.argv[resumeIndex+1]:undefined;
  if(resumeIndex>=0&&(!resumeId||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,150}$/.test(resumeId)))throw new Error('Pass an existing evaluation ID after --resume');
  let value:any;
  if(resumeId)value={queued:true,id:resumeId};
  else {
    const response=await fetch(base+'/api/evaluations',{method:'POST',headers,body:JSON.stringify({mode:'live'}),signal:AbortSignal.timeout(180000),redirect:'error'});
    value=await response.json();if(!response.ok)throw new Error(typeof value.error==='string'?value.error:'Could not start the live evaluation');
  }
  if(value.mode==='live'&&Array.isArray(value.cases))return value as DetailedEvaluationResult;
  if(!value.queued||typeof value.id!=='string')throw new Error('The server did not return a report or a persistent evaluation ID');
  console.error(`Following live evaluation ${value.id}. ${resumeId?'Resuming the existing run.':'Queued for background execution.'}`);
  const timeout=Number(process.env.ROOST_EVAL_TIMEOUT_MS||1800000),end=Date.now()+timeout;
  let reported=-1;
  while(Date.now()<end){
    await new Promise(resolve=>setTimeout(resolve,2000));
    const current=await fetch(base+'/api/evaluations',{headers,signal:AbortSignal.timeout(15000),redirect:'error'});
    if(!current.ok)throw new Error('Could not read progress. The background task may still be running.');
    const list=await current.json();
    const result=Array.isArray(list)?list.find(item=>item.id===value.id):null;
    if(result?.mode==='live'&&Array.isArray(result.cases)&&result.cases.length!==reported){
      reported=result.cases.length;await saveReport(result);
      const last=result.cases.at(-1);console.error(`Progress ${reported}/${result.total}, passed ${result.passed}. ${last?` ${last.id}: ${last.passed?'passed':last.detail}`:''}`);
    }
    if(result?.mode==='live'&&result.status!=='running'&&Array.isArray(result.cases)&&typeof result.total==='number'&&result.cases.length===result.total)return result;
  }
  throw new Error(`Timed out waiting for background evaluation ${value.id}. Check the run in the web app for its final outcome.`);
}

const live=process.argv.includes('--live');
let result:DetailedEvaluationResult;
if(live){result=await liveViaApi();}
else {
  const store=await getStore();
  try{result=await runContractEvaluation(store,process.env.ROOST_OWNER_ID||'personal');}
  finally{await store.close();await redisClient()?.quit().catch(()=>{});}
}
const file=await saveReport(result);
console.error(`${result.mode==='contract'?'Engineering checks':'Live model evaluation'}: ${result.passed}/${result.total}. Report: ${file}`);
console.log(JSON.stringify(result,null,2));
if(result.passed!==result.total)process.exitCode=1;
