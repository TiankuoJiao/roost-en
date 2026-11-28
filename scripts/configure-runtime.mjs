import { readFile,writeFile,mkdir,access } from 'node:fs/promises';
import { randomBytes,randomInt } from 'node:crypto';
import { parseEnv } from 'node:util';
import path from 'node:path';

const root=path.resolve(import.meta.dirname,'..');
const target=path.join(root,'.data','runtime.env');
async function envFile(file){try{return parseEnv(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}}
await mkdir(path.join(root,'.data'),{recursive:true});
try{await access(target);console.log('Existing runtime settings retained in .data/runtime.env');process.exit(0);}catch(e){if(e.code!=='ENOENT')throw e;}
const local=await envFile(path.join(root,'.env.local'));
const infra=await envFile(path.join(root,'.data','dev-infra.env'));
const hex=()=>randomBytes(32).toString('hex');
const values={
  POSTGRES_PASSWORD:infra.POSTGRES_PASSWORD||hex(),
  REDIS_PASSWORD:infra.REDIS_PASSWORD||hex(),
  ROOST_SANDBOX_TOKEN:infra.ROOST_SANDBOX_TOKEN||local.ROOST_SANDBOX_TOKEN||hex(),
  INNGEST_EVENT_KEY:infra.INNGEST_EVENT_KEY||local.INNGEST_EVENT_KEY||hex(),
  INNGEST_SIGNING_KEY:infra.INNGEST_SIGNING_KEY||local.INNGEST_SIGNING_KEY||hex(),
  ROOST_SECRET_KEY:local.ROOST_SECRET_KEY||hex(),
  ROOST_ACCESS_PASSWORD:local.ROOST_ACCESS_PASSWORD||('roost'+randomInt(100000,1000000)),
  OPENAI_API_KEY:local.OPENAI_API_KEY||process.env.OPENAI_API_KEY||'',
  OPENAI_BASE_URL:local.OPENAI_BASE_URL||'https://api.openai.com/v1',
  ROOST_MODEL:local.ROOST_MODEL||process.env.ROOST_MODEL||'gpt-4.1',
  ROOST_EMBEDDING_MODEL:local.ROOST_EMBEDDING_MODEL||'text-embedding-3-small',
  ROOST_PUBLIC_URL:'http://127.0.0.1:3101',
  ROOST_TIMEZONE:local.ROOST_TIMEZONE||'Europe/London',
  NEXT_PUBLIC_BASE_PATH:'',
};
// Single-quoted Compose dotenv values do not expand '$' in model tokens.
const serialize=(value)=>{if(/[\r\n\0]/.test(value))throw new Error('Environment values must be a single line');return "'"+value.replaceAll("'","\\'")+"'";};
await writeFile(target,Object.entries(values).map(([key,value])=>key+'='+serialize(value)).join('\n')+'\n',{flag:'wx',mode:0o600});
await writeFile(path.join(root,'.data','ACCESS.txt'),'Roost local address: '+values.ROOST_PUBLIC_URL+'\nAccess password: '+values.ROOST_ACCESS_PASSWORD+'\n',{mode:0o600});
console.log('Runtime settings saved. Local address: '+values.ROOST_PUBLIC_URL);
console.log('Access password is in .data/ACCESS.txt; model keys are not printed.');
