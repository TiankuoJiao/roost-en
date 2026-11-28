import { publicSettings } from './config';
import { redisHealthy } from './coordination';
import { sandboxStatus } from './sandbox';
import type { Store } from './types';
let cache:{at:number;value:Promise<Awaited<ReturnType<typeof health>>>}|undefined;
async function health(store:Store){
  const [settings,redis,sandbox,workflow]=await Promise.all([publicSettings(store),redisHealthy(),sandboxStatus(),(async()=>{
    try{const response=await fetch((process.env.INNGEST_BASE_URL||'http://127.0.0.1:8289')+'/health',{signal:AbortSignal.timeout(3000),cache:'no-store'});return response.ok;}catch{return false;}
  })()]);
  return {model:settings.hasApiKey,database:process.env.DATABASE_URL?'PostgreSQL + pgvector':'PGlite development mode',redis,workflow,sandbox:sandbox.available,details:[!settings.hasApiKey?'Model not configured':null,!redis?'Redis disconnected':null,!workflow?'Workflow service disconnected':null,!sandbox.available?sandbox.detail:null].filter((x):x is string=>!!x)};
}
export function getHealth(store:Store){if(!cache||cache.at<Date.now()-5000)cache={at:Date.now(),value:health(store)};return cache.value;}
