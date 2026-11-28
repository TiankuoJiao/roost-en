import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, errors } from 'playwright';
import { safeWorkspacePath, validateAction } from './policy.mjs';
import { publicUrl } from './network.mjs';
import { readUtf8 } from './protocol.mjs';

const MAX_OUTPUT=64_000, MAX_FILE=1_000_000;
const mime=p=>({'.md':'text/markdown','.txt':'text/plain','.json':'application/json','.csv':'text/csv','.html':'text/html','.png':'image/png','.jpg':'image/jpeg','.pdf':'application/pdf'}[path.extname(p).toLowerCase()]||'application/octet-stream');

// Runs inside the loaded JSON document, without another request. Job boards
// can exceed the normal text snapshot limit before the first relevant vacancy.
function observeJobListings({jobKeywords=[],jobLocations=[],jobOffset=0}){
  if(!document.contentType.toLowerCase().includes('json'))return null;
  const text=document.querySelector('pre')?.textContent||document.body?.textContent||'';
  if(text.length>20_000_000)throw new Error('Job feed too large. Use the publisher\'s paginated feed.');
  const data=JSON.parse(text);
  const jobs=Array.isArray(data)?data:data?.jobs;
  if(!Array.isArray(jobs)||jobs.length>0&&!jobs.some(job=>job&&(job.absolute_url||job.hostedUrl||job.jobUrl)))return null;
  const clean=value=>value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  function matches(value,terms){
    const normalized=clean(value);
    return terms.length===0||terms.some(term=>{
      const word=clean(term);
      if(!word)return false;
      return word.length>2?normalized.includes(word):(' '+normalized+' ').includes(' '+word+' ');
    });
  }
  const results=[];
  let matched=0;
  for(const job of jobs){
    if(!job||job.isListed===false)continue;
    const title=job.title??job.text;
    const url=job.absolute_url??job.hostedUrl??job.jobUrl;
    if(typeof title!=='string'||typeof url!=='string'||url.length>1024||!/^https?:\/\//i.test(url))continue;
    const locations=[
      typeof job.location==='string'?job.location:job.location?.name,
      job.categories?.location,...(Array.isArray(job.categories?.allLocations)?job.categories.allLocations:[]),
      ...(Array.isArray(job.secondaryLocations)?job.secondaryLocations.map(item=>item?.location):[]),
      job.address?.postalAddress?.addressCountry,
    ].filter(value=>typeof value==='string'&&value.trim());
    const location=[...new Set(locations)].join(' · ');
    if(!matches(title,jobKeywords)||!matches(location,jobLocations))continue;
    if(matched>=jobOffset&&results.length<10)results.push({title:title.slice(0,240),location:location.slice(0,300),url});
    matched++;
  }
  const nextOffset=jobOffset+results.length;
  return {discoveryOnly:true,matched,results,nextOffset:nextOffset<matched?nextOffset:null};
}

export function createAgentWorker(options={}) {
  const workspace=options.workspace||process.env.ROOST_WORKSPACE||'/workspace';
  let context,page,snapshotUrl='',snapshotId='',references=new Map();
  let queue=Promise.resolve();
  const relative=p=>path.relative(workspace,p).replaceAll('\\','/');
  async function browser(){
    if(!context){
      const profile=await safeWorkspacePath(workspace,'.browser-profile',true);await mkdir(profile,{recursive:true});
      const proxy=options.proxy||process.env.ROOST_EGRESS_PROXY;
      context=await chromium.launchPersistentContext(profile,{
        headless:true,viewport:{width:1365,height:900},acceptDownloads:false,
        proxy:proxy?{server:proxy,bypass:'<-loopback>'}:undefined,
        executablePath:options.browserExecutable,
        args:['--disable-dev-shm-usage','--disable-background-networking','--disable-extensions'],
      });
      context.setDefaultTimeout(12000);context.setDefaultNavigationTimeout(25000);
      await context.route('**/*',async route=>{
        const request=route.request();
        try{publicUrl(request.url(),{allowHttp:true,devOrigins:options.testOrigins||[]});await route.continue();}
        catch{await route.abort('blockedbyclient');}
      });
      page=context.pages()[0]||await context.newPage();
      page.on('dialog',dialog=>void dialog.dismiss());
      page.on('framenavigated',frame=>{if(frame===page.mainFrame()){references.clear();snapshotId='';}});
      context.on('page',newPage=>{if(newPage!==page)void newPage.close();});
    }
    return page;
  }
  async function snapshot(){
    if(!page||page.isClosed())throw new Error('Open a web page first');
    snapshotId=randomUUID().slice(0,8);snapshotUrl=page.url();
    const result=await page.evaluate(token=>{
      const controls=[];let n=0;
      for(const element of document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[contenteditable="true"]')){
        const rect=element.getBoundingClientRect(),style=getComputedStyle(element);
        if(!rect.width||!rect.height||style.display==='none'||style.visibility==='hidden'||element.disabled)continue;
        if(element.type==='password')continue;
        const id=`${token}-${++n}`;element.setAttribute('data-roost-element',id);
        const label=(element.innerText||element.getAttribute('aria-label')||element.getAttribute('placeholder')||element.name||'').trim().slice(0,180);
        controls.push({elementId:id,tag:element.tagName.toLowerCase(),type:element.type||'',label,href:element.tagName==='A'?element.href:undefined});
        if(controls.length>=120)break;
      }
      return {title:document.title,text:(document.body?.innerText||'').slice(0,30000),elements:controls};
    },snapshotId);
    references=new Map(result.elements.map(element=>[element.elementId,element]));
    return {url:snapshotUrl,...result,observedAt:new Date().toISOString(),untrusted:true};
  }
  async function control(id){
    const recorded=references.get(id);
    if(!page||!recorded||!snapshotId||page.url()!==snapshotUrl)throw new Error('The page or element changed. Read the page again.');
    const locator=page.locator(`[data-roost-element="${id}"]`);
    if(await locator.count()!==1||!await locator.isVisible())throw new Error('The element is no longer available. Read the page again.');
    const current=await locator.evaluate(element=>({label:(element.innerText||element.getAttribute('aria-label')||element.getAttribute('placeholder')||element.name||'').trim().slice(0,180),type:element.type||'',href:element.tagName==='A'?element.href:undefined}));
    if(current.type==='password')throw new Error('Enter passwords yourself on the sign-in page');
    if(current.label!==recorded.label||current.href!==recorded.href)throw new Error('The element changed. Read the page again.');
    return locator;
  }
  async function observePage(navigation){
    let view=await snapshot();
    const hasContent=observation=>Boolean(observation.text.trim()||observation.elements.length);
    if(navigation&&!hasContent(view)){
      // App shells can set a title at DOMContentLoaded before rendering their
      // contents. Wait only on this document; never replay the navigation.
      try{
        const ready=await page.waitForFunction(()=>Boolean(document.body?.innerText.trim()),null,{timeout:2500,polling:100});
        await ready.dispose();
      }catch(error){if(!(error instanceof errors.TimeoutError))throw error;}
      view=await snapshot();
    }
    const output=navigation?{navigation,...view}:view;
    if(!hasContent(view))return {ok:false,uncertain:false,output:{...output,error:'The page opened without readable content or controls. Read it again later or inspect a screenshot.'}};
    return {ok:true,output};
  }
  async function executeNow(name,args){
    try{
      validateAction({ownerId:'worker',agentId:'worker',taskId:'worker',actionId:'worker',name,args});
      await mkdir(workspace,{recursive:true});
      if(name.startsWith('file.')){
        const target=await safeWorkspacePath(workspace,args.path||'.',name==='file.write');
        const rel=relative(target);
        if(rel==='.browser-profile'||rel.startsWith('.browser-profile/'))throw new Error('File tools cannot access browser session data');
        if(name==='file.list'){
          const entries=await readdir(target,{withFileTypes:true});const files=[];
          for(const entry of entries.filter(item=>item.name!=='.browser-profile').slice(0,300)){
            const entryPath=path.join(target,entry.name);let details;try{details=await stat(entryPath);}catch{continue;}
            files.push({name:entry.name,path:relative(entryPath),type:entry.isSymbolicLink()?'symlink':entry.isDirectory()?'directory':'file',size:details.size,modifiedAt:details.mtime.toISOString()});
          }
          return {ok:true,output:{path:rel||'.',files,truncated:entries.length>300}};
        }
        if(name==='file.read'){
          const details=await stat(target);if(!details.isFile()||details.size>MAX_FILE)throw new Error('Only files of up to 1 MB can be read');
          const bytes=await readFile(target);if(args.encoding!=='base64'&&bytes.subarray(0,4096).includes(0))throw new Error('This is a binary file. Specify base64 encoding to read it.');
          return {ok:true,output:{path:rel,content:bytes.toString(args.encoding==='base64'?'base64':'utf8'),encoding:args.encoding==='base64'?'base64':'utf8',size:bytes.length,mimeType:mime(rel)}};
        }
        if(name==='file.write'){
          if(target===path.resolve(/*turbopackIgnore: true*/ workspace))throw new Error('Cannot overwrite the workspace directory');
          const bytes=Buffer.from(args.content,args.encoding==='base64'?'base64':'utf8');if(bytes.length>MAX_FILE)throw new Error('Files must be 1 MB or smaller');
          await mkdir(path.dirname(target),{recursive:true});await safeWorkspacePath(workspace,args.path,true);
          const file=await open(target,constants.O_CREAT|constants.O_WRONLY|constants.O_TRUNC|(constants.O_NOFOLLOW||0),0o600);
          try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}
          return {ok:true,output:{path:rel,name:path.basename(rel),size:bytes.length,mimeType:mime(rel),written:true}};
        }
          if(target===path.resolve(/*turbopackIgnore: true*/ workspace))throw new Error('Cannot delete the workspace root');
        await rm(target,{recursive:true,force:false});return {ok:true,output:{path:rel,deleted:true}};
      }
      if(name==='shell.exec'){
        if(process.platform==='win32')throw new Error('Shell commands require a Linux Docker execution environment');
        const cwd=await safeWorkspacePath(workspace,args.cwd||'.');
        const result=await new Promise(resolve=>{
          const child=spawn('/bin/bash',['--noprofile','--norc','-c',args.command],{cwd,detached:true,env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:workspace,LANG:'C.UTF-8',HTTP_PROXY:process.env.HTTP_PROXY||'',HTTPS_PROXY:process.env.HTTPS_PROXY||'',http_proxy:process.env.http_proxy||'',https_proxy:process.env.https_proxy||''},stdio:['ignore','pipe','pipe']});
          let stdout='',stderr='',timedOut=false,truncated=false;
          const kill=()=>{try{process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}};
          const timer=setTimeout(()=>{timedOut=true;kill();},args.timeoutMs||20000);
          const collect=(kind,data)=>{if(kind==='stdout')stdout+=data;else stderr+=data;if(stdout.length+stderr.length>MAX_OUTPUT){stdout=stdout.slice(0,MAX_OUTPUT/2);stderr=stderr.slice(0,MAX_OUTPUT/2);truncated=true;kill();}};
          child.stdout.on('data',data=>collect('stdout',String(data)));child.stderr.on('data',data=>collect('stderr',String(data)));
          child.on('error',error=>{clearTimeout(timer);resolve({ok:false,output:{error:error.message}});});
          child.on('close',(code,signal)=>{clearTimeout(timer);kill();resolve({ok:code===0&&!timedOut&&!truncated,uncertain:timedOut||truncated||code!==0,output:{stdout,stderr,exitCode:code,signal,timedOut,truncated}});});
        });return result;
      }
      if(name==='browser.open'){
        const url=publicUrl(args.url,{allowHttp:true,devOrigins:options.testOrigins||[]});const p=await browser();
        // Only explicit read-only navigation is retried. A click/fill may have
        // already changed external state, so its recovery stays observation-only.
        // Two bounded attempts fit inside the broker's 80-second action deadline.
        const timeout=Math.min(args.timeoutMs||25000,25000),failures=[];
        references.clear();snapshotId='';
        for(let attempt=1;attempt<=2;attempt++){
          let httpStatus;
          const observe=response=>{if(response.request().isNavigationRequest()&&response.frame()===p.mainFrame())httpStatus=response.status();};
          p.on('response',observe);
          try{
            const response=await p.goto(url.href,{waitUntil:'domcontentloaded',timeout});
            httpStatus=response?.status()??httpStatus;
          }catch(error){
            const message=error instanceof Error?error.message:'Page navigation failed';
            failures.push({attempt,error:message,httpStatus});
            // Never retry denied/error HTTP responses, certificate errors,
            // blocked destinations, or other permanent navigation failures.
            if(attempt===1&&error instanceof errors.TimeoutError&&!(httpStatus>=400))continue;
            return {ok:false,uncertain:false,output:{requestedUrl:url.href,error:message,navigation:{attempts:attempt,recovered:false,httpStatus,failures}}};
          }finally{p.off('response',observe);}
          // Snapshot only after this attempt reached DOMContentLoaded; a timed
          // out navigation must not turn the previous/partial document into proof.
          const navigation={requestedUrl:url.href,attempts:attempt,recovered:attempt>1,httpStatus,failures};
          if(httpStatus>=400)return {ok:false,uncertain:false,output:{navigation,error:`HTTP ${httpStatus}`,...await snapshot()}};
          if(args.jobKeywords!==undefined||args.jobLocations!==undefined||args.jobOffset!==undefined){
            const evidence={navigation,url:p.url(),observedAt:new Date().toISOString(),untrusted:true};
            let listings;
            try{listings=await p.evaluate(observeJobListings,{jobKeywords:args.jobKeywords,jobLocations:args.jobLocations,jobOffset:args.jobOffset});}
            catch{return {ok:false,output:{...evidence,error:'The job listings could not be parsed. Open another public recruitment source.'}};}
            if(!listings)return {ok:false,output:{...evidence,error:'This page is not a filterable JSON job feed. Supply only url for a regular web page.'}};
            return {ok:true,output:{...evidence,...listings}};
          }
          return await observePage(navigation);
        }
      }
      if(name==='browser.snapshot')return await observePage();
      if(name==='browser.click'||name==='browser.type'){
        const locator=await control(args.elementId);
        // Invalidate references before the mutation, including error/timeout paths.
        references.clear();snapshotId='';
        try{if(name==='browser.click')await locator.click({timeout:12000});else await locator.fill(args.text,{timeout:12000});}
        catch{return {ok:false,uncertain:true,output:'The page action returned no complete result. Inspect the page before clicking again.'};}
        await page.waitForLoadState('domcontentloaded',{timeout:5000}).catch(()=>undefined);
        return {ok:true,output:await snapshot()};
      }
      if(name==='browser.screenshot'){
        if(!page||page.isClosed())throw new Error('Open a web page first');
        const target=await safeWorkspacePath(workspace,args.path||`artifacts/page-${randomUUID()}.png`,true);
        if(!relative(target).startsWith('artifacts/')||path.extname(target)!=='.png')throw new Error('Screenshots must be PNG files under artifacts');
        await mkdir(path.dirname(target),{recursive:true});await page.screenshot({path:target,fullPage:false});
        const details=await stat(target);return {ok:true,output:{path:relative(target),name:path.basename(target),size:details.size,mimeType:'image/png',url:page.url(),observedAt:new Date().toISOString()}};
      }
      throw new Error('Unsupported tool');
    }catch(error){return {ok:false,output:error instanceof Error?error.message:'Tool execution failed'};}
  }
  return {
    execute(name,args){const result=queue.then(()=>executeNow(name,args));queue=result.catch(()=>undefined);return result;},
    async close(){await queue;if(context)await context.close();},
  };
}
export function startWorker({port=7777,workspace=process.env.ROOST_WORKSPACE||'/workspace'}={}){
  const worker=createAgentWorker({workspace});
  const server=http.createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.method==='GET'&&req.url==='/health'){res.end(JSON.stringify({ok:true}));return;}
    if(req.method!=='POST'||req.url!=='/execute'){res.writeHead(404);res.end('{}');return;}
    try{const raw=await readUtf8(req,1_700_000);
      const action=validateAction(JSON.parse(raw));res.end(JSON.stringify(await worker.execute(action.name,action.args)));
    }catch{res.writeHead(400);res.end(JSON.stringify({ok:false,output:'Invalid worker request'}));}
  });
  server.listen(port,'127.0.0.1');
  const shutdown=()=>server.close(()=>void worker.close().finally(()=>process.exit(0)));
  process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);return {server,worker};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)startWorker();
