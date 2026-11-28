import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { OWNER, secretKey } from './config';
import { getStore } from './store';
import { stamp, type Entity, type Store } from './types';
export const COOKIE='roost_en_session';
export class HttpError extends Error {constructor(public status:number,message:string){super(message);}}
export function equalSecret(a:string,b:string){return timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());}
interface Session extends Entity {expiresAt:number;revoked:boolean}
const sessionId=(nonce:string)=>'session-'+createHash('sha256').update(nonce).digest('hex');
export async function issueSession(store?:Store):Promise<string>{
  const nonce=randomBytes(16).toString('hex'),exp=Date.now()+7*86400000;
  await (store??await getStore()).put<Session>('settings',{...stamp(OWNER,sessionId(nonce)),expiresAt:exp,revoked:false});
  const payload=Buffer.from(JSON.stringify({ownerId:OWNER,exp,nonce})).toString('base64url');
  return payload+'.'+createHmac('sha256',await secretKey()).update(payload).digest('base64url');
}
async function parseSession(request:Request){
  const token=(request.headers.get('cookie')||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);
  if(!token)throw new HttpError(401,'Sign in to continue');
  const [payload,mac,...rest]=token.split('.');
  if(!payload||!mac||rest.length||!equalSecret(mac,createHmac('sha256',await secretKey()).update(payload).digest('base64url')))throw new HttpError(401,'Invalid session');
  try{const data=JSON.parse(Buffer.from(payload,'base64url').toString());if(data.ownerId!==OWNER||!Number.isFinite(data.exp)||data.exp<Date.now()||typeof data.nonce!=='string')throw new Error();return data as {ownerId:string;exp:number;nonce:string};}catch{throw new HttpError(401,'Session expired');}
}
export async function authenticate(request:Request,store?:Store):Promise<string>{
  if(process.env.ROOST_DEV_NO_AUTH==='1'&&process.env.NODE_ENV!=='production')return OWNER;
  const data=await parseSession(request);
  const record=await (store??await getStore()).get<Session>('settings',sessionId(data.nonce),OWNER);
  if(!record||record.revoked||record.expiresAt<Date.now())throw new HttpError(401,'Your session is no longer valid. Sign in again.');
  return data.ownerId;
}
export async function revokeSession(request:Request,store?:Store):Promise<void>{
  try{const data=await parseSession(request);await (store??await getStore()).mutate<Session>('settings',sessionId(data.nonce),OWNER,old=>old&&({...old,revoked:true,updatedAt:new Date().toISOString()}));}
  catch(error){if(!(error instanceof HttpError)||error.status!==401)throw error;}
}
export function checkOrigin(request:Request){
  if(['GET','HEAD','OPTIONS'].includes(request.method))return;
  const origin=request.headers.get('origin');
  const allowed=process.env.ROOST_PUBLIC_URL?new URL(process.env.ROOST_PUBLIC_URL).origin:new URL(request.url).origin;
  if(origin&&origin!==allowed)throw new HttpError(403,'Request origin does not match');
  if(request.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Cross-site request denied');
}
export async function body<T=Record<string,unknown>>(request:Request):Promise<T>{
  if(Number(request.headers.get('content-length')||0)>1_000_000)throw new HttpError(413,'Request too large');
  const text=await request.text();if(text.length>1_000_000)throw new HttpError(413,'Request too large');
  try{return JSON.parse(text) as T;}catch{throw new HttpError(400,'Invalid input format');}
}
export async function api(request:Request,fn:(owner:string)=>Promise<unknown>):Promise<Response>{
  try{checkOrigin(request);const result=await fn(await authenticate(request));return result instanceof Response?result:Response.json(result,{headers:{'Cache-Control':'no-store'}});}
  catch(error){const e=error as Error;return Response.json({error:e instanceof HttpError?e.message:publicError(e)}, {status:e instanceof HttpError?e.status:400});}
}
export function publicError(error:Error):string{
  const text=error.message.replace(/(?:\bsk-|Bearer\s+)[a-zA-Z0-9_\-.]+/g,'[Secret redacted]').slice(0,500);
  if(/password|postgres(?:ql)?:\/\/|ECONN|ENOTFOUND|connect E/i.test(text))return 'Could not connect to the service. Check its status.';
  return text||'The operation did not complete. Try again.';
}
