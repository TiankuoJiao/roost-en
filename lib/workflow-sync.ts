/** Register the deployed definitions before the dispatcher delivers new events. */
export async function syncWorkflows(){
  const base=process.env.ROOST_INTERNAL_URL||(process.env.NODE_ENV==='production'?'http://app:3100':process.env.ROOST_PUBLIC_URL||'http://127.0.0.1:3101');
  const url=base.replace(/\/$/,'')+(process.env.NEXT_PUBLIC_BASE_PATH||'')+'/api/inngest';
  const response=await fetch(url,{method:'PUT',signal:AbortSignal.timeout(15000),redirect:'error'});
  if(!response.ok)throw new Error('Workflow sync did not complete');
  const result=await response.json();if(result.message!=='Successfully registered')throw new Error('The workflow service did not confirm registration');
}
