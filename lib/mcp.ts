import http from 'node:http';
import https from 'node:https';
import { Readable, Transform } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpConnection, ToolResult } from './types';
import { isPublicAddress, isLoopbackHost, publicLookup, publicUrl } from '../sandbox/network.mjs';
export { isPublicAddress };

export function validateMcpUrl(input:string):URL {
  const devOrigins=process.env.NODE_ENV==='production'?[]:(process.env.ROOST_MCP_DEV_ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean);
  return publicUrl(input,{devOrigins});
}

// Resolve and validate DNS within the socket's lookup callback. Checking DNS
// before ordinary fetch would leave a second lookup vulnerable to rebinding.
function safeFetchFor(origin:string):typeof fetch {
  return async(input: string|URL|Request,init?:RequestInit):Promise<Response>=>{
    const request=input instanceof Request?input:null;
    const url=validateMcpUrl(request?.url||String(input));
    if(url.origin!==origin)throw new Error('MCP redirects to another origin are not permitted');
    const method=init?.method||request?.method||'GET';
    const headers=new Headers(request?.headers);new Headers(init?.headers).forEach((v,k)=>headers.set(k,v));
    for(const key of ['host','connection','content-length','transfer-encoding'])headers.delete(key);
    let body:Buffer|undefined;
    if(init?.body!==undefined&&init.body!==null){
      if(typeof init.body==='string')body=Buffer.from(init.body);
      else if(init.body instanceof Uint8Array)body=Buffer.from(init.body);
      else throw new Error('Unsupported MCP request body');
    }else if(request&&method!=='GET'&&method!=='HEAD')body=Buffer.from(await request.arrayBuffer());
    if(body&&body.length>2_000_000)throw new Error('MCP request is too large');
    if(body)headers.set('content-length',String(body.length));
    const signal=init?.signal||request?.signal;
    const allowLoopback=process.env.NODE_ENV!=='production'&&isLoopbackHost(url.hostname);
    return new Promise<Response>((resolve,reject)=>{
      const transport=url.protocol==='https:'?https:http;
      const outgoing=transport.request(url,{
        method,headers:Object.fromEntries(headers),agent:false,
        lookup:((hostname:string,options:unknown,callback:(error:Error|null,address:unknown,family?:number)=>void)=>{
          publicLookup(hostname,{allowLoopback}).then(entries=>{
            if(typeof options==='object'&&options!==null&&'all' in options&&options.all)callback(null,entries);
            else callback(null,entries[0].address,entries[0].family);
          },error=>callback(error,undefined));
        }) as never,
      },incoming=>{
        if((incoming.statusCode||0)>=300&&(incoming.statusCode||0)<400){incoming.destroy();reject(new Error('MCP redirects are not allowed'));return;}
        const responseHeaders=new Headers();for(const [key,value] of Object.entries(incoming.headers))if(value!==undefined)responseHeaders.set(key,Array.isArray(value)?value.join(', '):value);
        const status=incoming.statusCode||500;
        let received=0;
        const limiter=new Transform({transform(chunk,_encoding,done){received+=chunk.length;if(received>2_000_000){incoming.destroy();done(new Error('MCP response too large'));}else done(null,chunk);}});
        incoming.on('error',error=>limiter.destroy(error));
        const stream=[204,205,304].includes(status)?null:Readable.toWeb(incoming.pipe(limiter)) as ReadableStream<Uint8Array>;
        resolve(new Response(stream,{status,headers:responseHeaders}));
      });
      outgoing.on('error',reject);outgoing.setTimeout(30000,()=>outgoing.destroy(new Error('MCP network timeout')));
      const abort=()=>outgoing.destroy(new Error('MCP request aborted'));
      if(signal?.aborted){abort();return;}signal?.addEventListener('abort',abort,{once:true});
      outgoing.on('close',()=>signal?.removeEventListener('abort',abort));outgoing.end(body);
    });
  };
}

async function withClient<T>(connection:McpConnection,operation:(client:Client)=>Promise<T>):Promise<T>{
  if(!connection.enabled)throw new Error('This MCP connection is disabled');
  const url=validateMcpUrl(connection.url);
  const headers:Record<string,string>={};
  for(const [key,value] of Object.entries(connection.headers||{})){
    if(/^(host|connection|content-length|transfer-encoding|cookie)$/i.test(key)||/[\r\n]/.test(key+value))throw new Error('MCP header is not allowed');
    headers[key]=value;
  }
  const client=new Client({name:'roost',version:'0.1.0'},{capabilities:{}});
  const transport=new StreamableHTTPClientTransport(url,{requestInit:{headers},fetch:safeFetchFor(url.origin),reconnectionOptions:{maxRetries:0,maxReconnectionDelay:1000,initialReconnectionDelay:1000,reconnectionDelayGrowFactor:1.5}});
  try {await client.connect(transport,{timeout:20000});return await operation(client);} finally {await client.close().catch(()=>undefined);}
}
export interface McpToolInfo {name:string;description:string;inputSchema:Record<string,unknown>;annotations?:Record<string,unknown>}
export async function listMcpTools(connection:McpConnection):Promise<McpToolInfo[]>{
  return withClient(connection,async client=>{
    const output:McpToolInfo[]=[];let cursor:string|undefined;
    for(let page=0;page<10;page++){
      const response=await client.listTools(cursor?{cursor}:undefined,{timeout:20000});
      for(const tool of response.tools)output.push({name:tool.name,description:tool.description||'',inputSchema:tool.inputSchema,annotations:tool.annotations});
      cursor=response.nextCursor;if(!cursor)break;
    }
    return output.slice(0,300);
  });
}
export async function callMcpTool(connection:McpConnection,name:string,args:Record<string,unknown>):Promise<ToolResult>{
  if(!connection.enabled)return {ok:false,output:'This MCP connection is disabled'};
  if(!connection.allowedTools.includes(name))return {ok:false,output:'This tool is not allowed on this connection'};
  if(!args||typeof args!=='object'||Array.isArray(args)||JSON.stringify(args).length>1_000_000)return {ok:false,output:'MCP arguments are invalid or too large'};
  let dispatched=false;
  try{
    return await withClient(connection,async client=>{
      dispatched=true;
      const response=await client.callTool({name,arguments:args},undefined,{timeout:30000,resetTimeoutOnProgress:false});
      const encoded=JSON.stringify(response);
      if(encoded.length>500_000)return {ok:false,output:'The MCP receipt is too large to store safely',uncertain:true};
      return {ok:response.isError!==true,output:response};
    });
  }catch(error){return {ok:false,uncertain:dispatched,output:dispatched?'The MCP call returned no complete receipt. Verify its outcome.':error instanceof Error?error.message:'MCP connection failed'};}
}
