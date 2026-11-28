import type {Decision,DecisionContext} from './model';
import type {indexedVacancies} from './vacancy-evidence';

const tableRequest=/对比表|比较表|岗位表|职位表|表格|comparison table|compare.{0,30}table|table.{0,30}(?:roles?|jobs?|positions?|vacancies)/i;
const weekPlan=/(?:七天|7\s*天|一周|7[ -]days?|seven[ -]days?|week).{0,18}(?:计划|清单|准备|plan|checklist)|(?:计划|清单|plan).{0,14}(?:七天|一周|week)/i;
const weekdays=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const chineseDigits='零一二三四五六七八九';
function requestedCount(prompt:string){
  const match=/([1-9]\d?|[一二两三四五六七八九十])\s*(?:个|份|条)\s*[^，。？！\n]{0,60}(?:岗位|职位|工作机会)/.exec(prompt)
    ??/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[\w -]+\s+)?(?:roles?|jobs?|vacanc(?:y|ies)|positions?)\b/i.exec(prompt);
  if(!match)return null;
  const word=match[1].toLowerCase();
  if(word==='两')return 2;
  if(word==='十')return 10;
  if(chineseDigits.includes(word))return chineseDigits.indexOf(word);
  return Number(word)||['','one','two','three','four','five','six','seven','eight','nine','ten'].indexOf(word);
}
type Positions=ReturnType<typeof indexedVacancies>['verified'];
export function vacancyMaterials(context:DecisionContext,positions:Positions){
  const {task,agent,room}=context;
  const table=tableRequest.test(task.prompt),week=weekPlan.test(task.prompt),quantity=requestedCount(task.prompt);
  if((!table&&!week)||!positions.size||quantity===null||quantity<=0||positions.size<quantity)return null;
  const jobs=[...positions.entries()].slice(0,quantity);
  const onlyChat=/只(?:需|要)?在群|只(?:需|要)?在对话|不用(?:生成|创建|写入)?文件|不要(?:生成|创建)?文件|chat only|only in (?:the )?chat|no files|do not (?:create|save) (?:a |any )?files?/i.test(task.prompt);
  const requestedFile=!onlyChat&&/下载|附件|生成.{0,12}文件|保存.{0,8}文件|\.md\b|\.csv\b|spreadsheet|downloadable|attachment|(?:write|generate|produce|create|save).{0,24}\bfiles?\b/i.test(task.prompt);
  const files=context.agents.find(member=>member.ownerId===task.ownerId&&member.enabled&&member.slug==='files'&&room.agentIds.includes(member.id));
  const assignment=task.stack.at(-1)!;
  const parent=task.stack.length===1&&agent.slug==='steward';
  const delegated=context.events?.some(e=>e.ownerId===task.ownerId&&e.taskId===task.id&&e.type==='handoff'&&e.data.accepted===true&&e.data.targetAgentId===files?.id);
  const assembling=parent||files?.id===agent.id;
  if(!assembling)return null;
  const writes=(context.actions??[]).filter(a=>a.ownerId===task.ownerId&&a.taskId===task.id&&a.action.name==='file.write'&&a.state==='completed'&&a.result?.ok&&!a.result.uncertain&&
    a.result.artifactIds?.some(id=>a.action.agentId===agent.id||assignment.input?.artifactIds.includes(id)));
  const texts=writes.flatMap(a=>typeof a.action.args.content==='string'&&a.action.args.encoding!=='base64'?[a.action.args.content]:[]);
  const returns=(context.messages??[]).filter(m=>m.ownerId===task.ownerId&&m.taskId===task.id&&m.agentId===files?.id&&m.role==='assistant'&&m.id.endsWith('-reply'));
  const distinct=[...new Set([...texts,...returns.map(m=>m.content)].map(s=>s.trim()).filter(Boolean))];
  const complete=(text:string)=>{
    const lines=text.split(/\r?\n/);
    const rows=lines.filter(line=>line.includes('|')||line.includes('\t')||line.split(',').length>=3);
    const tableOK=!table||jobs.every(([url,job])=>rows.some(row=>row.includes(url)||row.includes(job.applyUrl)||row.toLowerCase().includes(job.title.toLowerCase()))&&(!/(?:链接|link|url)/i.test(task.prompt)||text.includes(url)||text.includes(job.applyUrl)));
    const planOK=!week||Array.from({length:7},(_,i)=>new RegExp('(?:第\\s*(?:'+(i+1)+'|'+chineseDigits[i+1]+')\\s*[天日]|(?:day|d)\\s*'+(i+1)+'\\b|\\b'+weekdays[i]+'\\b|(?:周|星期)'+('一二三四五六日'[i])+')','i')).every(day=>day.test(text));
    return tableOK&&planOK;
  };
  const body=distinct.find(complete)??(complete(distinct.join('\n\n'))?distinct.join('\n\n'):'');
  const delivered=body&&(!requestedFile||texts.length&&complete(texts.join('\n\n')))?body:'';
  const evidence=jobs.map(([url,job])=>`${job.title} (${job.company}, ${job.location})\nDetails: ${url}\nRole: ${job.role}\nEligibility: ${job.eligibility}\nApply: ${job.apply} ${job.applyUrl}`.slice(0,1900));
  const defaultFile='artifacts/'+task.id+'/job-comparison-and-preparation.md';
  const customFile=/\.(?:md|csv|txt|docx|xlsx|pdf|json)\b|\b(?:excel|xlsx|csv|pdf|word)\b/i.test(task.prompt);
  let handoff:Decision|null=null;
  if(parent&&files&&!delegated&&!delivered&&!task.stack.some(frame=>frame.agentId===files.id)){
    const items=[table?'a job comparison table':'',week?'a seven-day plan with a concrete exercise each day':''].filter(Boolean).join(' and ');
    handoff={kind:'handoff',message:'Jobs verified. Asking '+files.name+' to prepare '+items+'.',targetAgentId:files.id,toolName:null,argsJson:null,wakeAt:null,
      deliverable:{summary:`Use the ${jobs.length} verified roles and application links to prepare ${items}. Include the working links and key skills. ${onlyChat?'Deliver the full result in the chat.':customFile?'Create a file in the requested format and location.':'Use file.write to save the complete content at '+defaultFile+'. Return the actual file and a brief summary.'} Original request: ${task.prompt.slice(0,2500)}`,
        facts:evidence,artifactIds:[]}};
  }
  return {handoff,delivered,parent,delegated:Boolean(delegated),requestedFile,complete,evidence,writes:writes.length,defaultFile,
    writeDefault:!parent&&!onlyChat&&!customFile&&assignment.assignment.includes(defaultFile)&&!context.actions?.some(a=>a.ownerId===task.ownerId&&a.taskId===task.id&&a.action.agentId===agent.id&&a.action.name==='file.write')};
}
