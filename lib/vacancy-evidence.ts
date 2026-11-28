import type {DecisionContext} from './model';
import {pageAddress} from './web-evidence';

interface Listing{url:string; title:string; location:string; directory:string}
interface Detail{title:string; text:string; apply:string; applyUrl:string}
const junior=/初级|应届|入门|\b(junior|graduates?|new grad|entry[ -]level|early career|associate)\b/i;
const uk=/\b(United Kingdom|U\.?K\.?|Great Britain|England|Wales|Scotland|Northern Ireland|London|Manchester|Cambridge|Oxford|Bristol|Birmingham|Leeds|Edinburgh|Glasgow|Belfast|Cardiff|Reading|Nottingham|Sheffield|Newcastle|Southampton|Brighton|Liverpool|Coventry|Bournemouth)\b/i;
const fullStack=/full[ -]?stack|front[ -]?end.{0,140}back[ -]?end|back[ -]?end.{0,140}front[ -]?end/i;
const agentResponsibilities=/(?:build|develop|design|deliver|deploy|ship|implement|create|integrat|maintain|architect|test)\w*[^.\n]{0,140}\b(?:AI agents?|agents?,? (?:integrations|workflows)|agentic (?:systems|workflows)|conversational agents?)\b/i;
const unsuitable=/self[- ]funded.{0,120}(?:training|programme|course)|(?:course|training|programme) fees apply|(?:this (?:position|vacancy|opportunity|role)|applications?) (?:has|have|is|are) (?:been filled|closed)|no longer accepting applications/i;
const applyLabel=/^(apply(?: (?:now|today|for (?:this|the) (?:job|role|position)))?|application|submit(?: (?:your|my))? application)$/i;
const specificLocation=[[/伦敦|\bLondon\b/i,/\bLondon\b/i],[/剑桥|\bCambridge\b/i,/\bCambridge\b/i],[/曼彻斯特|\bManchester\b/i,/\bManchester\b/i],[/爱丁堡|\bEdinburgh\b/i,/\bEdinburgh\b/i]];

function attributedEmployer(title:string){
  const match=/^Job Application for .+ at (.+)$/i.exec(title)??/.+ @ (.+)$/.exec(title);
  return match?.[1]?.trim()||'Employer not disclosed';
}
function direction(prompt:string){
  return {full:/全栈|full[ -]?stack/i.test(prompt),agents:/智能体|AI[ -]?Agent|agentic|人工智能代理/i.test(prompt),junior:junior.test(prompt),
    cities:specificLocation.filter(([match])=>match.test(prompt)).map(([,city])=>city),
    additionalConstraints:/签证|薪资|年薪|薪酬|担保|赞助|远程|兼职|实习岗位|只限|仅限|\b(visa|sponsorship|salary|remote|part[ -]time|internship only|exclusively)\b/i.test(prompt)};
}
function relevant(listing:Listing,query:ReturnType<typeof direction>){
  if(query.additionalConstraints||!uk.test(listing.location)||query.cities.length&&!query.cities.some(city=>city.test(listing.location)))return false;
  if(query.junior&&(!junior.test(listing.title)||/\b(senior|principal|staff|director|head of)\b/i.test(listing.title)))return false;
  const software=/\b(software|full[ -]?stack|web) (?:developer|engineer)/i.test(listing.title);
  const ai=/\b(?:AI|agent(?:ic)?|machine learning|LLM)\b/i.test(listing.title)&&/\b(?:engineer|developer)\b/i.test(listing.title);
  return query.full&&software||query.agents&&ai;
}
export function indexedVacancies(context:DecisionContext){
  const listings=new Map<string,Listing>(),details=new Map<string,Detail>(),opens=new Map<string,number>(),blank=new Set<string>(),aliases=new Map<string,string>();
  const active=new Map<string,string>();
  for(const record of context.actions??[]){
    if(record.taskId!==context.task.id||record.ownerId!==context.task.ownerId||record.state!=='completed'||!record.result||record.result.uncertain)continue;
    const {name,agentId}=record.action;
    if(name!=='browser.open'&&name!=='browser.snapshot')continue;
    const output=record.result.output;
    if(!output||typeof output!=='object')continue;
    const page=output as Record<string,unknown>,url=pageAddress(page.url),requested=pageAddress(record.action.args.url);
    if(name==='browser.open'){
      if(requested)opens.set(requested,(opens.get(requested)??0)+1);
      if(url&&url!==requested)opens.set(url,(opens.get(url)??0)+1);
      active.delete(agentId);
    }else if(!url||active.get(agentId)!==url)continue;
    if(!url)continue;
    if(page.discoveryOnly===true){
      if(!record.result.ok||!Array.isArray(page.results))continue;
      for(const row of page.results){
        const target=pageAddress(row?.url);
        if(target&&typeof row.title==='string'&&typeof row.location==='string'&&!listings.has(target))listings.set(target,{url:target,title:row.title.trim(),location:row.location.trim(),directory:url});
      }
      continue;
    }
    const title=typeof page.title==='string'?page.title.trim():'';
    const text=typeof page.text==='string'?page.text.trim():'';
    const wall=/^(request blocked|access denied|just a moment|security checkpoint|verify (?:that )?you are human)/i;
    if(wall.test(title)||wall.test(text))continue;
    const status=(page.navigation as {httpStatus?:number}|undefined)?.httpStatus;
    if(!text&&!details.has(url)&&(record.result.ok||typeof status==='number'&&status>=200&&status<300&&typeof page.text==='string'&&Array.isArray(page.elements)&&!page.elements.length)){
      blank.add(url);
      if(record.result.ok)active.set(agentId,url);
      continue;
    }
    if(!record.result.ok||!text){blank.delete(url);continue;}
    active.set(agentId,url);blank.delete(url);
    if(requested&&requested!==url)aliases.set(requested,url);
    const controls=Array.isArray(page.elements)?page.elements:[];
    const apply=controls.find(el=>typeof el?.label==='string'&&applyLabel.test(el.label.trim()));
    if(!apply)continue;
    const application=pageAddress(apply.href);
    const applyUrl=application&&new URL(application).origin===new URL(url).origin?application:url;
    details.set(url,{title,text,apply:apply.label.trim(),applyUrl});
  }
  const query=direction(context.task.prompt);
  const matches=[...listings.values()].filter(item=>relevant(item,query));
  const verified=new Map<string,{company:string;title:string;location:string;eligibility:string;role:string;apply:string;applyUrl:string;directory:string}>();
  for(const item of matches){
    const detail=details.get(aliases.get(item.url)??item.url);
    if(!detail||unsuitable.test(detail.text)||!([detail.title,detail.text.slice(0,600)].some(s=>s.toLowerCase().includes(item.title.toLowerCase()))))continue;
    const lines=detail.text.split(/\n+/).map(line=>line.trim()).filter(line=>line.length>24);
    const role=lines.find(line=>query.agents&&agentResponsibilities.test(line)||query.full&&fullStack.test(line));
    if(!role)continue;
    const eligibility=lines.find(line=>/(?:personal|academic) projects|you.{0,15}(?:finishing|graduat(?:ed|ing)) (?:a |your )?degree|up to.{0,6}\d years.{0,22}experience|bachelor.{0,45}degree/i.test(line))??item.title;
    verified.set(item.url,{company:attributedEmployer(detail.title),title:item.title,location:item.location,eligibility:eligibility.slice(0,350),role:role.slice(0,500),apply:detail.apply,applyUrl:detail.applyUrl,directory:item.directory});
  }
  // Unvisited candidates precede a single retry of an empty application shell.
  // An HTTP denial, closed listing or readable mismatch never receives this retry.
  const next=matches.find(item=>!opens.has(item.url))??matches.find(item=>blank.has(item.url)&&opens.get(item.url)===1);
  return {verified,next,matches};
}
