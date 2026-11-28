import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentWorker } from '../sandbox/worker.mjs';
const dirs:string[]=[];
afterEach(async()=>{for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
async function workspace(){const dir=await mkdtemp(join(tmpdir(),'roost-en-worker-'));dirs.push(dir);return dir;}
describe('container worker filesystem',()=>{
  it('writes and reads actual workspace files and reports observations',async()=>{
    const root=await workspace();const worker=createAgentWorker({workspace:root});
    try{
      expect((await worker.execute('file.write',{path:'notes/report.md',content:'# Actual report'})).ok).toBe(true);
      expect(await readFile(join(root,'notes','report.md'),'utf8')).toBe('# Actual report');
      const result=await worker.execute('file.read',{path:'notes/report.md'});expect(result.ok).toBe(true);expect(JSON.stringify(result.output)).toContain('# Actual report');
      expect(JSON.stringify((await worker.execute('file.list',{path:'notes'})).output)).toContain('report.md');
      expect((await worker.execute('file.delete',{path:'notes/report.md'})).ok).toBe(true);
      expect((await worker.execute('file.read',{path:'notes/report.md'})).ok).toBe(false);
    }finally{await worker.close();}
  });
  it('refuses workspace deletion and binary output masquerading as text',async()=>{
    const root=await workspace();const worker=createAgentWorker({workspace:root});
    try{
      expect((await worker.execute('file.delete',{path:'.'})).ok).toBe(false);
      expect((await worker.execute('file.write',{path:'binary.bin',content:'AAECAw==',encoding:'base64'})).ok).toBe(true);
      expect((await worker.execute('file.read',{path:'binary.bin'})).ok).toBe(false);
    }finally{await worker.close();}
  });
  it('cannot overwrite files through a link to another workspace',async()=>{
    const root=await workspace(),outside=await workspace();await symlink(outside,join(root,'escape'),'junction');
    const worker=createAgentWorker({workspace:root});
    try{expect((await worker.execute('file.write',{path:'escape/forbidden.txt',content:'no'})).ok).toBe(false);}finally{await worker.close();}
  });
  it('refuses browser actions without a current observed element',async()=>{
    const worker=createAgentWorker({workspace:await workspace()});
    try{expect((await worker.execute('browser.click',{elementId:'invented'})).ok).toBe(false);}finally{await worker.close();}
  });
});
