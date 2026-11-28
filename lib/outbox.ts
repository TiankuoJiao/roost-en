import { inngest } from './inngest';
import { stamp,type Entity,type Store } from './types';
import { withLease } from './coordination';
export interface Outbox extends Entity {name:string;data:Record<string,unknown>;state:'pending'|'sent';attempts:number;sentAt?:string;lastError?:string}
export async function enqueue(store:Store,ownerId:string,id:string,name:string,data:Record<string,unknown>){
  return store.mutate<Outbox>('outbox',id,ownerId,current=>current??{...stamp(ownerId,id),name,data,state:'pending',attempts:0});
}
export async function dispatchOutbox(store:Store,ownerId:string,send=(event:{id:string;name:string;data:Record<string,unknown>})=>inngest.send(event)){
  const result=await withLease(store,ownerId,'outbox',async lease=>{
    store=lease.store;
    const records=(await store.list<Outbox>('outbox',ownerId)).filter(e=>e.state==='pending').slice(0,100);
    let sent=0;
    for(const record of records){
      try{await lease.assertCurrent();await send({id:record.id,name:record.name,data:record.data});await store.put('outbox',{...record,state:'sent',sentAt:new Date().toISOString(),attempts:record.attempts+1,updatedAt:new Date().toISOString()});sent++;}
      catch{await store.put('outbox',{...record,attempts:record.attempts+1,lastError:'Workflow service unavailable. The message has been saved.',updatedAt:new Date().toISOString()});break;}
    }
    return sent;
  });
  return result??0;
}
