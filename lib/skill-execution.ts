export interface SkillExecutionResult {ok:boolean;output:unknown;error?:string}
/** No agent workspace, browser session, credentials or expected test output is sent. */
export async function executeIsolatedSkill(script:string,input:Record<string,unknown>):Promise<SkillExecutionResult>{
  const endpoint=process.env.ROOST_SANDBOX_URL,token=process.env.ROOST_SANDBOX_TOKEN;
  if(!endpoint||!token)throw new Error('Skill validation service is not configured');
  const url=new URL(endpoint);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('Invalid skill execution endpoint');
  const response=await fetch(url.origin+'/skills/execute',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({script,input,timeoutMs:10000}),signal:AbortSignal.timeout(30000),redirect:'error'});
  if([429,502,503,504].includes(response.status))throw new Error('Skill validation service temporarily unavailable');
  const result=await response.json();
  if(!response.ok||typeof result.ok!=='boolean')throw new Error('Skill execution service returned an invalid result');
  return {ok:result.ok,output:result.output,error:typeof result.error==='string'?result.error:undefined};
}
