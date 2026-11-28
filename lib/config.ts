import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stamp, type Entity, type Store } from './types';

export const OWNER=process.env.ROOST_OWNER_ID||'personal';
export function dataDir(){return process.env.ROOST_DATA_DIR||path.join(process.cwd(),'.data');}
let secret:Promise<Buffer>|undefined;
export function secretKey():Promise<Buffer> {
  return secret??=(async()=>{
    if(process.env.ROOST_SECRET_KEY){
      const bytes=Buffer.from(process.env.ROOST_SECRET_KEY,'hex');
      if(bytes.length!==32)throw new Error('ROOST_SECRET_KEY must be a 32-byte hexadecimal key');return bytes;
    }
    const dir=dataDir();await mkdir(dir,{recursive:true});const file=path.join(dir,'secret.key');
    try{return Buffer.from((await readFile(file,'utf8')).trim(),'hex');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    const key=randomBytes(32);
    try{await writeFile(file,key.toString('hex'),{flag:'wx',mode:0o600});return key;}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;return Buffer.from((await readFile(file,'utf8')).trim(),'hex');}
  })();
}
export async function encrypt(value:string):Promise<string> {
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',await secretKey(),iv);
  return Buffer.concat([iv,cipher.update(value,'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64');
}
export async function decrypt(value:string):Promise<string> {
  const bytes=Buffer.from(value,'base64');if(bytes.length<28)throw new Error('Corrupt secret record');
  const cipher=createDecipheriv('aes-256-gcm',await secretKey(),bytes.subarray(0,12));cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString('utf8');
}
interface Settings extends Entity {model:string;baseUrl:string;encryptedKey?:string;embeddingModel:string}
export async function modelSettings(store:Store,ownerId=OWNER){
  const saved=await store.get<Settings>('settings','model-'+ownerId,ownerId);
  return {model:saved?.model||process.env.ROOST_MODEL||process.env.OPENAI_MODEL||'gpt-4.1',
    baseUrl:saved?.baseUrl||process.env.OPENAI_BASE_URL||'https://api.openai.com/v1',
    apiKey:saved?.encryptedKey?await decrypt(saved.encryptedKey):process.env.OPENAI_API_KEY||'',
    embeddingModel:saved?.embeddingModel||process.env.ROOST_EMBEDDING_MODEL||'text-embedding-3-small'};
}
export async function publicSettings(store:Store,ownerId=OWNER){const s=await modelSettings(store,ownerId);return {model:s.model,baseUrl:s.baseUrl,hasApiKey:!!s.apiKey,embeddingModel:s.embeddingModel};}
export async function updateSettings(store:Store,ownerId:string,input:{model?:string;baseUrl?:string;apiKey?:string;embeddingModel?:string}){
  const old=await store.get<Settings>('settings','model-'+ownerId,ownerId);const settings=await modelSettings(store,ownerId);
  const baseUrl=input.baseUrl??settings.baseUrl;
  const url=new URL(baseUrl);if(url.protocol!=='https:'&&!(process.env.NODE_ENV!=='production'&&['localhost','127.0.0.1'].includes(url.hostname)))throw new Error('The model endpoint must use HTTPS');
  if(url.username||url.password||url.search||url.hash)throw new Error('The model endpoint cannot contain credentials, a query or a fragment. Use the API key field for credentials.');
  const value:Settings={...(old??stamp(ownerId,'model-'+ownerId)),model:(input.model??settings.model).trim(),baseUrl,embeddingModel:input.embeddingModel??settings.embeddingModel,encryptedKey:old?.encryptedKey,updatedAt:new Date().toISOString()};
  if(!value.model||value.model.length>150)throw new Error('Invalid model name');
  if(input.apiKey!==undefined&&input.apiKey.trim())value.encryptedKey=await encrypt(input.apiKey.trim());
  await store.put('settings',value);return publicSettings(store,ownerId);
}
