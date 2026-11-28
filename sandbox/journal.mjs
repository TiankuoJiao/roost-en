import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
function canonical(value) {if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));return value;}
export class ActionJournal {
  constructor(directory){this.directory=directory;this.pending=new Map();}
  key(a){return createHash('sha256').update(JSON.stringify([a.ownerId,a.agentId,a.taskId,a.actionId])).digest('hex');}
  fingerprint(a){return createHash('sha256').update(JSON.stringify(canonical(a))).digest('hex');}
  async read(a){try{return JSON.parse(await readFile(path.join(this.directory,`${this.key(a)}.json`),'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}}
  async save(a,record){
    await mkdir(this.directory,{recursive:true,mode:0o700});
    const target=path.join(this.directory,`${this.key(a)}.json`),temporary=`${target}.${randomUUID()}.tmp`;
    const file=await open(temporary,'wx',0o600);
    try{await file.writeFile(JSON.stringify(record));await file.sync();}finally{await file.close();}
    await rename(temporary,target);
    // Flush the directory entry on filesystems that support directory fsync.
    try{const dir=await open(this.directory,'r');try{await dir.sync();}finally{await dir.close();}}catch(error){if(!['EINVAL','EPERM','EISDIR','EBADF','ENOTSUP'].includes(error.code))throw error;}
  }
  async markStarted(a){await this.save(a,{fingerprint:this.fingerprint(a),state:'started',at:new Date().toISOString()});}
  async execute(a,fn){
    const key=this.key(a);
    const previous=this.pending.get(key)||Promise.resolve();
    const next=previous.catch(()=>undefined).then(()=>this.executeLocked(a,fn));this.pending.set(key,next);
    try{return await next;}finally{if(this.pending.get(key)===next)this.pending.delete(key);}
  }
  async executeLocked(a,fn){
    const prior=await this.read(a);
    if(prior&&prior.fingerprint!==this.fingerprint(a))throw new Error('Action ID conflict: arguments changed');
    if(prior?.state==='completed')return prior.result;
    if(prior?.state==='started'||prior?.state==='uncertain')return {ok:false,uncertain:true,output:'This action may already have run. Check the workspace or page before repeating it.'};
    await this.markStarted(a);
    let result;
    try{result=await fn();}catch{result={ok:false,uncertain:true,output:'The connection was interrupted. Verify the action outcome before continuing.'};}
    await this.save(a,{fingerprint:this.fingerprint(a),state:result.uncertain?'uncertain':'completed',result,at:new Date().toISOString()});
    return result;
  }
}
