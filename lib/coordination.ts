import { createHash,randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { stamp, LeaseLostError,type Entity,type Store,type StoreGuard } from './types';

let redis:Redis|undefined;
export function redisClient():Redis|undefined {
  if(!process.env.REDIS_URL)return undefined;
  if(!redis){redis=new Redis(process.env.REDIS_URL,{maxRetriesPerRequest:1,connectTimeout:3000,lazyConnect:true,retryStrategy:times=>times<4?Math.min(times*500,2000):null});redis.on('error',()=>{});}
  return redis;
}
export async function redisHealthy(){try{return await redisClient()?.ping()==='PONG';}catch{return false;}}
export async function notify(ownerId:string,data:unknown){try{await redisClient()?.publish('roost:events:'+ownerId,JSON.stringify(data));}catch{/* Durable database remains authoritative. */}}
interface Lease extends Entity {token:string;expiresAt:number;fence:number}
export interface LeaseHandle extends StoreGuard {store:Store;assertCurrent:()=>Promise<void>}
export const leaseIdentity=(ownerId:string,key:string)=>'lease-'+createHash('sha256').update(JSON.stringify([ownerId,key])).digest('hex');
export async function withLease<T>(store:Store,ownerId:string,key:string,fn:(lease:LeaseHandle)=>Promise<T>):Promise<T|null>{
  const id=leaseIdentity(ownerId,key),token=randomUUID(),ttl=180000;
  const lease=await store.mutate<Lease>('settings',id,ownerId,old=>!old||old.expiresAt<=Date.now()?{...stamp(ownerId,id),token,expiresAt:Date.now()+ttl,fence:(old?.fence??0)+1}:old);
  if(lease?.token!==token)return null;
  const guard:StoreGuard={leaseId:id,ownerId,token,fence:lease.fence};
  if(!store.withGuard)throw new Error('Task execution requires a database with atomic lease checks');
  const handle:LeaseHandle={...guard,store:store.withGuard(guard),assertCurrent:async()=>{
    const current=await store.get<Lease>('settings',id,ownerId);
    if(!current||current.token!==token||current.fence!==guard.fence||current.expiresAt<=Date.now())throw new LeaseLostError();
  }};
  const cache=redisClient();
  try{await cache?.set('roost:lease:'+ownerId+':'+key,token,'PX',ttl);}catch{}
  const timer=setInterval(()=>{void store.mutate<Lease>('settings',id,ownerId,old=>old?.token===token&&old.fence===guard.fence&&old.expiresAt>Date.now()?{...old,expiresAt:Date.now()+ttl,updatedAt:new Date().toISOString()}:null).catch(()=>{});},45000);timer.unref();
  try{return await fn(handle);}
  finally{
    clearInterval(timer);
    await store.mutate<Lease>('settings',id,ownerId,old=>old?.token===token?{...old,expiresAt:0}:null);
    try{await cache?.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end",1,'roost:lease:'+ownerId+':'+key,token);}catch{}
  }
}
