import {z} from 'zod';
import type {Decision,DecisionContext} from './model';

export const FactSchema=z.object({
  entity:z.string().trim().min(1),field:z.string().trim().min(1),home:z.string().nullable(),
  sourceUrl:z.string().nullable(),quote:z.string().max(500).nullable(),
});
type Fact=z.infer<typeof FactSchema>;
export type SourcePolicy='open_public'|'official_sites'|'exact_pages';
function normalized(value:string){
  return value.normalize('NFKC').toLowerCase().replace(/[’‘]/g,"'").replace(/[“”]/g,'"').replace(/\s+/g,' ').trim();
}
export function pageAddress(value:unknown){
  if(typeof value!=='string')return '';
  try{
    const url=new URL(value);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return '';
    url.hash='';
    for(const key of [...url.searchParams.keys()]){
      const tracking=/^(?:utm_.+|gh_src|lever-source|lever-origin)$/i.test(key);
      const reedListing=/(^|\.)reed\.co\.uk$/.test(url.hostname)&&/^\/jobs\/[^/]+\/\d+\/?$/.test(url.pathname);
      if(tracking||reedListing&&['sid','filter','source'].includes(key))url.searchParams.delete(key);
    }
    return url.href;
  }catch{return '';}
}
export function observedWebPages(context:DecisionContext){
  const visited=new Set<string>(),blocked=new Set<string>();
  const unavailable=new Map<string,string>();
  const documents=new Map<string,string>(),links=new Map<string,Map<string,string>>();
  const bodies=new Map<string,{title:string;text:string}>();
  const metadata=new Map<string,{url:string;title:string}>();
  const activePage=new Map<string,string>();
  for(const record of context.actions??[]){
    if(record.ownerId!==context.task.ownerId||record.taskId!==context.task.id||record.state!=='completed')continue;
    const {name,agentId}=record.action;
    if(name!=='browser.open'&&name!=='browser.snapshot')continue;
    const result=record.result;
    const page=result?.output&&typeof result.output==='object'?result.output as Record<string,unknown>:{};
    const landed=pageAddress(page.url);
    if(name==='browser.snapshot'&&(!landed||activePage.get(agentId)!==landed))continue;
    const requested=name==='browser.snapshot'?landed:pageAddress(record.action.args.url);
    if(!requested)continue;
    visited.add(requested);
    if(landed)visited.add(landed);
    // Some sites deliver an access wall with HTTP 200. Match the title/leading
    // text, not a word buried in a legitimate job description or article.
    const wall=/^(request (?:was )?blocked|access denied|too many requests|just a moment|verify (?:that )?you are human|security checkpoint)\b/i;
    const title=String(page.title??'').trim();
    const status=Number((page.navigation as {httpStatus?:number})?.httpStatus??0);
    const notFound=/^(?:404\b|page not found\b|page (?:does not|doesn't) exist\b|not found(?:\s*[|–—-]|$))/i;
    const consent=!!landed&&['consent.google.com','consent.youtube.com'].includes(new URL(landed).hostname);
    if(!result?.ok||result.uncertain||status>=400||notFound.test(title)||wall.test(title)||wall.test(String(page.text??'').trim().slice(0,120))||consent){
      unavailable.set(requested,consent?'Redirected to a consent page':status>=400?'HTTP '+status:'No readable content');
      blocked.add(requested);
      if(landed)blocked.add(landed);
      for(const url of [requested,landed]){documents.delete(url);bodies.delete(url);links.delete(url);metadata.delete(url);}
      activePage.delete(agentId);
    }else{
      unavailable.delete(requested);
      blocked.delete(requested);
      if(landed)blocked.delete(landed);
      if(landed&&page.discoveryOnly!==true){
        activePage.set(agentId,landed);
        metadata.set(landed,{title,url:new URL(String(page.url)).href});
        const anchors=new Map<string,string>();
        const controls=Array.isArray(page.elements)?page.elements:[];
        for(const element of controls){
          const href=pageAddress(element?.href),label=typeof element?.label==='string'?element.label.trim():'';
          if(href&&label&&!anchors.has(href))anchors.set(href,label);
        }
        links.set(landed,anchors);
        if(typeof page.text==='string'&&page.text.trim()){
          documents.set(landed,normalized([page.title,page.text,...controls.map(el=>el?.label)].join(' ')));
          bodies.set(landed,{title,text:page.text});
        }
      }else activePage.delete(agentId);
    }
  }
  const latestRead=(context.actions??[]).findLast(record=>record.ownerId===context.task.ownerId&&record.taskId===context.task.id&&record.action.agentId===context.agent.id&&record.action.name.startsWith('browser.'));
  return {visited,blocked,unavailable,documents,bodies,links,metadata,canObserve:activePage.has(context.agent.id)&&latestRead?.action.name==='browser.open'};
}

type WebPages=ReturnType<typeof observedWebPages>;
type EvidencePage={url:string;title:string;lines:string[]};
const omittedLines='[…]';

// A reviewer references lines from actual receipts. Keep the footer as well as
// the opening: contact details are often below a long menu or navigation list.
export function publicEvidenceLines(pages:WebPages):EvidencePage[]{
  const docs=[...pages.metadata].filter(([,meta])=>meta.url.length<=3000).slice(-6);
  const perPage=Math.floor(29500/Math.max(1,docs.length));
  return docs.map(([key,meta])=>{
    const url=meta.url,title=meta.title.slice(0,350),text=pages.bodies.get(key)?.text??'';
    const budget=perPage-url.length-title.length-10;
    const lines=text.split('\n');
    if(text.length<=budget&&lines.length<=240)return {url,title,lines};
    const half=Math.floor((budget-omittedLines.length-2)/2);
    const head=lines.slice(0,120).join('\n').slice(0,half);
    const tail=lines.slice(-120).join('\n').slice(-half);
    return {url,title,lines:[...head.split('\n'),omittedLines,...tail.split('\n')]};
  });
}

export function resolveEvidenceQuotes(facts:Fact[],evidence:EvidencePage[]):Fact[]{
  const sources=new Map(evidence.map(page=>[pageAddress(page.url),page.lines]));
  return facts.map(fact=>{
    const value=fact.quote?.trim();
    if(!value||!/^@L\d/i.test(value))return fact;
    const span=/^@L([1-9]\d*)(?:-L([1-9]\d*))?$/i.exec(value);
    const lines=sources.get(pageAddress(fact.sourceUrl));
    if(!span||!lines)return {...fact,quote:null};
    const start=Number(span[1]),end=Number(span[2]??span[1]);
    if(start>end||end>lines.length)return {...fact,quote:null};
    const selected=lines.slice(start-1,end),quote=selected.join('\n').trim();
    if(!quote||quote.length>500||selected.includes(omittedLines))return {...fact,quote:null};
    return {...fact,quote};
  });
}

function hasQuote(fact:Fact,pages:WebPages){
  const quote=fact.quote&&normalized(fact.quote);
  return !!quote&&!!pages.documents.get(pageAddress(fact.sourceUrl))?.includes(quote);
}
function host(address:string){
  return new URL(address).hostname.replace(/^www\./,'');
}
export function verifiedVacancy(url:string,facts:Fact[],pages:WebPages){
  const document=pages.documents.get(url);
  if(!document||/self[- ]funded.{0,120}(training|programme|course)|(?:course|training|programme) fees apply/.test(document))return false;
  const supported=new Set(facts.filter(fact=>pageAddress(fact.sourceUrl)===url&&hasQuote(fact,pages)).map(fact=>fact.field.toLowerCase()));
  return ['role','eligibility','location','apply'].every(field=>supported.has(field));
}
export function partialResearch(decision:Decision,context:DecisionContext,summary:string,content:string):Decision{
  const message=[summary,content].filter(Boolean).join('\n\n');
  return context.task.stack.length===1?{...decision,message,completionRejected:summary}:{...decision,message};
}
const reservation=/\b(?:book(?:ing|ings)?|pre[- ]?book(?:ing)?|reserv(?:e|ation|ations))\b|预约|预订|订票/i;
const specialAdmission=/\b(?:imax|cinema|films?|workshops?|guided tours?|performances?|temporary exhibitions?|special exhibitions?|interactive exhibits?|members only|school groups?)\b|临展|特展|电影|导览|工作坊|团体/i;
const generalAdmission=/general (?:admission|entry)|standard (?:entry|admission)|museum entry|permanent collection|普通入场|常设展|一般入场/i;
const compactName=(name:string)=>normalized(name).replace(/[^\p{L}\p{N}]/gu,'');
const ratingField=/评分|星级|rating|review score/i;
const websiteField=/^(?:(?:官方网站|官网)(?:链接|入口|网址|地址|主页)?|homepage|official (?:site|website|homepage)(?: url| link)?|website(?: address)?)$/i;
const independentBookshop=/\bindependent (?:bookshop|bookstore|bookseller)s?\b|独立书店/i;
const ratingEvidence=/(?:\d(?:\.\d+)?\s*(?:\/\s*5|out of 5|stars?|颗星|分)|(?:rat(?:ed|ing)|review score|评分)\D{0,18}\d(?:\.\d+)?)/i;
const ratingClaim=/好评如潮|广受好评|备受好评|评价(?:普遍|总体|非常|相当|较|很)?(?:高|好)|口碑(?:不错|极佳|很好|很高)|评分(?:很高|较高|高达|[为是\s]*\d)|排名(?:第一|靠前|[第前]\s*\d)|(?:\d(?:\.\d+)?\s*(?:星好评|分好评|\/\s*5|out of 5|stars?))|(?:highly|top|well)[- ](?:rated|ranked|reviewed)|excellent reviews/i;
const addressEvidence=/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b|\b\d{1,6}[A-Z]?\s+(?:[\p{L}.'’-]+\s+){0,6}(?:street|road|avenue|lane|drive|way|square|terrace|place|gates?|boulevard|st|rd|ave)\b|\b\d{1,6}\s+[\p{L}.'’-]+(?:\s+[\p{L}.'’-]+){0,4},\s*[\p{L}]|[\p{L}]{2,}(?:路|街|道|巷)\s*\d+\s*号/iu;
function hasPhoneNumber(quote:string){
  return (quote.match(/(?:\+|\()?\d[\d ()-]{5,}\d/g)??[]).some(candidate=>{
    const digits=candidate.replace(/\D/g,'');
    return digits.length>=7&&digits.length<=15&&!/^\d{4}-\d{2}-\d{2}$/.test(candidate);
  });
}

const venueFields=[
  {label:'Website',field:/官网|网站|homepage|website/i,asked:/官网|网站|网址|订座|订位|预订|菜单链接|homepage|website|official (?:link|url)|booking|reserv/i},
  {label:'Address',field:/地址|位置|地点|address|location/i},
  {label:'Dishes',field:/招牌|菜品|推荐菜|菜式|代表菜|特色菜|菜肴|dish(?:es)?|signature/i},
  {label:'Specialty',field:/菜系|主营|特色|经营|独立|店铺类型|商户类型|cuisine|specialt|features?|products?|independen|business.type|category|relevant business feature/i},
  {label:'Opening hours',field:/营业时间|开放时间|hours?/i,asked:/营业|时间|几点|开门|关门|开放|open|hours/i},
  {label:'Phone',field:/电话|phone|contact/i,asked:/电话|联系|订位|phone|contact|call/i},
  {label:'Delivery',field:/外送|外卖|线上点餐|order.online|delivery/i,asked:/外卖|外送|点餐|送餐|delivery|order/i},
  {label:'Price',field:/价格|价位|费用|price|cost/i,asked:/价|费用|人均|多少钱|预算|便宜|平价|实惠|price|cost|budget|cheap|affordable|[£$€]/i},
  {label:'Rating',field:ratingField,asked:/评分|星级|多少分|rating|stars?|review score/i},
];
function scopedVenueFacts(facts:Fact[],request:string){
  const entities=new Map(facts.map(f=>[f.entity,f]));
  const relevant=facts.filter(f=>{
    const def=venueFields.find(item=>item.field.test(f.field));
    if(def?.asked&&!def.asked.test(request))return false;
    if((def?.label==='Specialty'||def?.label==='Dishes')&&f.quote){
      const aliases=f.entity.split(/[（()）·]/u).map(compactName).filter(Boolean);
      const parts=f.quote.trim().split(/\s*[·|]\s*/u);
      const branding=aliases.includes(compactName(parts[0]));
      if(branding&&(parts.length===1||(parts.length===2&&/^[A-Z]{2,}(?:[ -][A-Z]+){0,2}$/.test(parts[1]))))return false;
    }
    return true;
  });
  for(const [entity,source] of entities){
    const labels=relevant.filter(f=>f.entity===entity).map(f=>venueFields.find(item=>item.field.test(f.field))?.label);
    if(!labels.includes('Address'))relevant.push({...source,field:'Location',sourceUrl:null,quote:null});
    if(!labels.includes('Dishes')&&!labels.includes('Specialty'))relevant.push({...source,field:'Relevant business feature',sourceUrl:null,quote:null});
  }
  return relevant;
}
function venueRecommendation(assignment:string,supported:Fact[],values:Map<Fact,string|null>){
  if(!/餐馆|中餐|餐厅|饭店|书店|咖啡|茶馆|restaurant|bookshop|bookstore|caf[eé]/i.test(assignment))return null;
  const merchants=new Map<string,{lines:Set<string>;urls:Set<string>}>();
  for(const f of supported){
    const value=values.get(f);
    if(!value)continue;
    const name=f.entity.replace(/\s*[（(]([^()（）]+)[）)]$/u,(match,alias:string,offset:number)=>normalized(f.entity.slice(0,offset)).includes(normalized(alias))?'':match);
    const entry=merchants.get(name)??{lines:new Set<string>(),urls:new Set<string>()};
    merchants.set(name,entry);
    const def=venueFields.find(item=>item.field.test(f.field));
    if(def?.asked&&!def.asked.test(assignment))continue;
    const url=pageAddress(f.sourceUrl);
    if(url)entry.urls.add(url);
    if(/^(?:店名|商户名称|名称|name|business name)$/i.test(f.field))continue;
    if(value===url)continue;
    const brief=def?.label==='Specialty'&&!/特色|菜系|主营|cuisine|specialt/i.test(assignment)?value.match(/^.{1,200}?[.!?。！？](?=\s|$)/u)?.[0]??value:value;
    const label=def?.label==='Phone'&&!hasPhoneNumber(value)?'Contact':def?.label??f.field;
    entry.lines.add(label+': '+brief);
  }
  return [...merchants].map(([name,entry])=>[name,...entry.lines,...[...entry.urls].map(url=>'Source: '+url)].join('\n')).join('\n\n');
}

// A local directory may introduce a named shop in a standalone heading and
// describe it a few lines below. Stop at navigation or the next listing.
function shopProfileQuote(fact:Fact,text:string){
  if(!fact.quote||!/独立身份|独立性|经营性质|主营|经营特色|商店类型|店铺类型|independen|business[ _]type|specialt|specialis|\bproducts?\b|_products?\b/i.test(fact.field))return false;
  const names=fact.entity.split(/[（()）·]/u).map(compactName).filter(name=>name.length>=3);
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const quote=normalized(fact.quote);
  for(const [i,line] of lines.entries()){
    if(!names.includes(compactName(line)))continue;
    for(const next of lines.slice(i+1,i+5)){
      if(/^(?:visit (?:website|site)|website|read more|view details|官网|查看详情)$/i.test(next))break;
      if(next.length<90&&!/[.!?。！？:：]/.test(next)&&/^\p{Lu}[\p{L}'’-]*(?:\s+(?:\p{Lu}[\p{L}'’-]*|&|and|of|the|at)){0,7}$/u.test(next))break;
      if(normalized(next).includes(quote))return true;
    }
  }
  return false;
}

// A secondary publisher can describe several institutions on the same site.
// Bind the evidence to the subject of this page, not to a link in its footer.
function relevantSubject(fact:Fact,sourceUrl:string,title:string,text:string){
  const home=pageAddress(fact.home);
  const onOfficialHost=home&&host(home)===host(sourceUrl);
  const aliases=fact.entity.split(/[（()）·]/u).map(name=>name.trim()).filter(Boolean);
  const pageIdentity=compactName(title+' '+new URL(sourceUrl).pathname);
  if(aliases.some(name=>compactName(name).length>=3&&pageIdentity.includes(compactName(name))))return true;
  if(onOfficialHost){
    // A trading style can add "& Company" to the brand. Accept the short
    // identity only on its own homepage or branded general information page.
    const labels=title.split(/\s+[|–—-]\s+/).map(label=>label.trim()).filter(Boolean);
    const brand=compactName(host(sourceUrl).split('.')[0]);
    const corporateAlias=aliases.some(name=>compactName(name.replace(/\s+(?:(?:&|and)\s+company|ltd\.?|limited|inc\.?)$/i,''))===brand);
    if(brand.length>=4&&corporateAlias&&labels.some(label=>compactName(label)===brand)&&
      labels.every(label=>compactName(label)===brand||/^(?:visit(?: us)?|our shop|contact(?: us)?|about(?: us)?|home|menu)$/i.test(label)))return true;
    if(/^(?:home|homepage|welcome|contact(?: us)?|about(?: us)?|menu)$/i.test(title.trim())){
      const headings=text.split(/\r?\n/).slice(0,20).map(compactName);
      return aliases.some(name=>compactName(name).length>=3&&headings.includes(compactName(name)));
    }
    // A generic visit page on the institution's own site may have no name in
    // its title. A named detail page in a different location needs a match.
    return !aliases.some(name=>/[a-z]{3}/i.test(name))||/^(visit|visitor information|opening hours|tickets|admission)$/i.test(title);
  }
  const officialLabel=home&&host(home).split('.')[0];
  return Boolean(officialLabel&&officialLabel.length>=5&&pageIdentity.includes(compactName(officialLabel)));
}

// Determine the meaning of the complete observed sentence, never of a quote
// fragment such as "need to book" taken from "don't need to book".
function reservationEvidence(fact:Fact,body:string){
  const quote=normalized(fact.quote||'');
  if(!quote)return null;
  const lines=body.split(/\r?\n/).map(normalized).filter(Boolean);
  for(const [index,line] of lines.entries()){
    if(!line.includes(quote)&&!quote.includes(line))continue;
    const sentences=line.split(/(?<=[.!?。！？])\s+/);
    for(const sentence of sentences){
      if(!sentence.includes(quote)&&!quote.includes(sentence))continue;
      if(!reservation.test(sentence))continue;
      const nearby=[...lines.slice(Math.max(0,index-2),index).filter(previous=>previous.length<=90),line].join(' ');
      if(specialAdmission.test(sentence)||specialAdmission.test(nearby)&&!generalAdmission.test(sentence))continue;
      if(/(?:no (?:need|requirement) to|(?:do(?:es)? not|don't|doesn't) (?:need|have) to|need not)\s+(?:pre[- ]?)?book|(?:no (?:advance )?(?:booking|reservation)(?:s)? (?:is |are )?(?:required|needed|necessary)|(?:booking|reservations?) (?:is |are )?(?:not (?:required|needed|necessary)|optional))|无需(?:提前)?(?:预约|预订)|不需要(?:提前)?(?:预约|预订)/i.test(sentence))return 'Booking not required';
      if(/(?:booking|reservations?).{0,45}(?:encouraged|recommended|advised)|(?:recommend|should).{0,35}(?:book|reserv)|建议(?:提前)?(?:预约|预订)/i.test(sentence))return 'Booking recommended';
      if(/(?:must|need to|have to|please)\s+(?:be\s+)?(?:pre[- ]?book|book.{0,55}(?:in advance|before|ticket))|(?:booking|reservations?) (?:is |are )?(?:required|essential|mandatory)|(?:pre[- ]?book|reserve).{0,40}in advance|须(?:提前)?(?:预约|预订)|需提前(?:预约|预订)/i.test(sentence))return 'Book in advance';
    }
  }
  return null;
}
function publicFactValue(fact:Fact,pages:WebPages){
  const source=pageAddress(fact.sourceUrl),field=fact.field.trim().replaceAll('_',' ');
  // Browser metadata is scoped to the final page. Neither a title pasted into
  // another document nor a URL mentioned in its body proves page identity.
  const meta=pages.metadata.get(source);
  if(/^(?:页面标题|网页标题|(?:page|document) title)$/i.test(field))
    return meta?.title&&fact.quote&&normalized(fact.quote)===normalized(meta.title)?meta.title:null;
  if(/^(?:(?:来源|页面|网页|最终)(?:地址|网址|链接|URL)|(?:source|page|final) (?:url|link|address))$/i.test(field))
    return meta&&(!fact.quote||pageAddress(fact.quote)===source)?meta.url:null;
  const body=pages.bodies.get(source);
  if(!body)return null;
  if(websiteField.test(field)){
    const home=pageAddress(fact.home),homepage=pages.bodies.get(home);
    if(!homepage||host(home)!==host(source)||!relevantSubject(fact,home,homepage.title,homepage.text))return null;
    return home;
  }
  if(!fact.quote||!normalized(body.text).includes(normalized(fact.quote)))return null;
  if(/^(?:店名|名称|商户名称|name|business name)$/i.test(fact.field.trim())&&
    compactName(fact.entity)===compactName(fact.quote)&&body.text.split(/\r?\n/).some(line=>normalized(line)===normalized(fact.quote!)))return fact.quote;
  if(!relevantSubject(fact,source,body.title,body.text)&&!shopProfileQuote(fact,body.text))return null;
  if(/电话|联系电话|telephone|phone number|\bphone\b/i.test(fact.field)&&!hasPhoneNumber(fact.quote))return null;
  if(/(?:街道|门店|店铺|联系)?地址|(?:street |postal |shop )?address/i.test(fact.field)&&!addressEvidence.test(fact.quote)){
    const lines=body.text.split(/\r?\n/).map(normalized).filter(Boolean);
    if(!lines.some((line,i)=>i>0&&/^(?:address|地址)[:：]?$/.test(lines[i-1])&&line===normalized(fact.quote!)))return null;
  }
  if(ratingField.test(fact.field)&&!ratingEvidence.test(fact.quote))return null;
  if(reservation.test(fact.field)&&!specialAdmission.test(fact.field))return reservationEvidence(fact,body.text);
  if(/价|费|price|cost|fee/i.test(fact.field)&&!/(?:free|no charge|at no cost|pay what|[£€$]\s*\d|\d\s*(?:元|英镑|gbp)|免费)/i.test(fact.quote))return null;
  if(/时间|几点|hours|clos(?:e|ing)|opening time/i.test(fact.field)&&!/\d{1,2}[:.]\d{2}|\d{1,2}\s*(?:am|pm|点|时)|midnight|noon/i.test(fact.quote))return null;
  return fact.quote;
}

function recoverVenueAddress(fact:Fact,pages:WebPages,policy:SourcePolicy):Fact{
  if(policy==='exact_pages'||venueFields.find(item=>item.field.test(fact.field))?.label!=='Address'||publicFactValue(fact,pages)!==null)return fact;
  const home=pageAddress(fact.home);
  if(!home)return fact;
  const postcode=/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
  const postcodes=new Set<string>(),streets=new Set<string>();
  const candidates:{url:string;quote:string}[]=[];
  for(const [url,body] of pages.bodies){
    const pathname=new URL(url).pathname;
    if(host(url)!==host(home)||!/^\/(?:(?:pages?\/)?(?:visit(?:-us)?|contact(?:-us)?|find-us|location)\/?)?$/i.test(pathname))continue;
    if(!relevantSubject(fact,url,body.title,body.text))continue;
    const lines=body.text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    for(const [i,line] of lines.entries()){
      for(const match of line.matchAll(new RegExp(postcode,'gi')))postcodes.add(compactName(match[0]));
      if(!/^\d{1,6}[a-z]?(?:[-/]\d{1,6})?\s+\p{L}/iu.test(line)||line.length>160)continue;
      const quote=postcode.test(line)?line:line+'\n'+(lines[i+1]??'');
      const match=postcode.exec(quote);
      if(!match||quote.length>190)continue;
      const street=quote.slice(0,match.index).split(/[,\n]/)[0];
      streets.add(compactName(street));
      candidates.push({url,quote});
    }
  }
  if(postcodes.size!==1||streets.size!==1||!candidates.length)return fact;
  const exact=fact.quote&&candidates.find(candidate=>normalized(candidate.quote)===normalized(fact.quote!));
  const selected=exact||candidates.sort((a,b)=>b.quote.length-a.quote.length)[0];
  return {...fact,sourceUrl:selected.url,quote:selected.quote};
}

function observedMerchantHome(entity:string,pages:WebPages){
  const names=entity.split(/[（()）·]/u).map(compactName).filter(name=>name.length>=3);
  const matches=[...pages.bodies].filter(([url,body])=>{
    if(new URL(url).pathname!=='/')return false;
    const titles=body.title.split(/\s*[|·–—]\s*/u).map(compactName);
    const headings=body.text.split(/\r?\n/).slice(0,18).map(compactName);
    return names.some(name=>titles.includes(name)&&headings.includes(name));
  });
  return matches.length===1?matches[0][0]:undefined;
}

function recoverIndependentBookshop(fact:Fact,pages:WebPages,policy:SourcePolicy){
  if(policy==='exact_pages'||!/(?:relevant business feature|独立|independen)/i.test(fact.field)||publicFactValue(fact,pages)!==null)return fact;
  const home=pageAddress(fact.home);
  for(const [url,body] of pages.bodies){
    const own=!!home&&host(home)===host(url);
    if(!own&&policy==='official_sites')continue;
    const about=own&&/^\/(?:(?:pages?\/)?about(?:-us)?\/?)?$/i.test(new URL(url).pathname)&&relevantSubject(fact,url,body.title,body.text);
    for(const line of body.text.split(/\r?\n/).map(s=>s.trim())){
      if(line.length>500||!independentBookshop.test(line))continue;
      const candidate={...fact,field:'Independent status',sourceUrl:url,quote:line};
      if(shopProfileQuote(candidate,body.text)||about&&/^(?:we (?:are|run)|we['’]re|our (?:shop|bookshop|store)|我们)/i.test(line))return candidate;
    }
  }
  return fact;
}

function requestedSourcePolicy(prompt:string,modelPolicy:SourcePolicy):SourcePolicy{
  const exclusive=/(?:只|仅)(?:限|准|允许|能|用|从|通过|根据|依据|参考|使用|采用|看|查|信任|相信).{0,24}(?:官网|官方)|(?:严格|必须).{0,12}(?:官网|官方)|(?:官网|官方).{0,12}(?:唯一|限定|才算)|(?:only|exclusively|solely).{0,30}official|official (?:sites?|sources?) (?:only|exclusively)|不要(?:使用|用|引用)?第三方/i;
  if(exclusive.test(prompt)&&modelPolicy!=='exact_pages')return 'official_sites';
  if(modelPolicy==='official_sites'&&/(?:给|附|提供|列出|发).{0,12}官网.{0,5}(?:链接|网址)|(?:include|give|provide).{0,16}official.{0,8}(?:link|url)/i.test(prompt))return 'open_public';
  return modelPolicy;
}
function recoverVisitFact(fact:Fact,pages:WebPages,policy:SourcePolicy):Fact{
  // Recover only explicit basic visitor policies from the actual detail-page
  // body. A link back to the named institution identifies third-party profiles.
  const home=pageAddress(fact.home);
  if(!home||policy==='exact_pages')return fact;
  const search=reservation.test(fact.field)?'booking':/价格|费用|票价|入场费|price|cost|fee/i.test(fact.field)?'cost':/时间|几点|hours|closing/i.test(fact.field)?'hours':null;
  if(!search||specialAdmission.test(fact.field))return fact;
  const candidates=[...pages.bodies].sort(([a],[b])=>Number(host(b)===host(home))-Number(host(a)===host(home)));
  for(const [url,body] of candidates){
    if(!relevantSubject(fact,url,body.title,body.text))continue;
    const official=host(url)===host(home);
    const publisherLinks=pages.links.get(url);
    if(!official&&(policy==='official_sites'||![...publisherLinks??[]].some(([target,label])=>host(target)===host(home)&&/website|official site|官网/i.test(label))))continue;
    for(const line of body.text.split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&s.length<=450)){
      if(specialAdmission.test(line)&&!generalAdmission.test(line))continue;
      let candidate=false;
      if(search==='cost')candidate=/^(?:(?:general |standard )?(?:admission|entry)\s*(?:is|:)?\s*free\b|free (?:entry|admission|to all)\b|普通入场免费)/i.test(line);
      if(search==='hours')candidate=/^(?:(?:open|opening hours)\s*[:-]?\s*)?(?:daily|every day|monday\s*[-–—]\s*sunday|每日|每天)[^;\n]{0,32}\d{1,2}[:.]\d{2}\s*[-–—]\s*\d{1,2}[:.]\d{2}/i.test(line);
      if(search==='booking')candidate=reservation.test(line)&&(generalAdmission.test(line)||/your visit|all visitors|入场|参观/i.test(line));
      if(!candidate)continue;
      const recovered={...fact,quote:line,sourceUrl:url};
      if(publicFactValue(recovered,pages))return recovered;
    }
  }
  return fact;
}
export function checkPublicFacts(context:DecisionContext,pages:WebPages,decision:Decision,facts:Fact[],policy:SourcePolicy,check:{toolName:string;argsJson:string}|null,partialDelivery:string|null,accepted=false,simpleVenue=false):(Decision&{evidenceComplete?:true})|null{
  policy=requestedSourcePolicy(context.task.prompt,policy);
  const assignment=context.task.stack.at(-1)?.assignment??context.task.prompt;
  if(simpleVenue&&policy!=='exact_pages'){
    facts=facts.map(f=>{
      const home=observedMerchantHome(f.entity,pages);
      return home?{...f,home,sourceUrl:websiteField.test(f.field.trim().replaceAll('_',' '))?home:f.sourceUrl}:f;
    });
  }
  if(simpleVenue&&accepted){
    const request=context.task.prompt+' '+assignment;
    facts=scopedVenueFacts(facts,request).map(f=>recoverVenueAddress(f,pages,policy));
    if(independentBookshop.test(request)){
      for(const [entity,source] of new Map(facts.map(f=>[f.entity,f]))){
        if(!facts.some(f=>f.entity===entity&&(/relevant business feature|独立|independen/i.test(f.field)||independentBookshop.test(f.quote??''))))
          facts.push({...source,field:'Independent status',sourceUrl:null,quote:null});
      }
      facts=facts.map(f=>recoverIndependentBookshop(f,pages,policy));
    }
  }
  const ratingRequested=ratingField.test(assignment)&&!/(?:不需要|不用|不必|不要).{0,4}(?:评分|星级|评价|口碑)|(?:without|no need for) (?:a |the )?rating/i.test(assignment);
  if(ratingRequested){
    const needed=new Map(facts.map(f=>[f.entity,{...f,field:'Customer rating',quote:null,sourceUrl:null}]));
    for(const f of facts)if(ratingField.test(f.field))needed.delete(f.entity);
    facts=[...facts,...needed.values()];
  }
  const bookingRequested=reservation.test(assignment)&&(generalAdmission.test(assignment)||!specialAdmission.test(assignment));
  const checkBooking=bookingRequested&&(facts.some(f=>reservation.test(f.field))||reservation.test(decision.message));
  if(checkBooking){
    const alsoNeeded=new Map(facts.map(f=>[f.entity,{...f,field:'General admission booking',quote:null,sourceUrl:null}]));
    for(const f of facts)if(reservation.test(f.field)&&!specialAdmission.test(f.field))alsoNeeded.delete(f.entity);
    facts=[...facts,...alsoNeeded.values()];
  }
  let recovered=false;
  if(checkBooking){
    facts=facts.map(fact=>{
      if(publicFactValue(fact,pages)!==null&&(policy!=='official_sites'||pageAddress(fact.home)&&host(pageAddress(fact.sourceUrl))===host(pageAddress(fact.home))))return fact;
      const next=recoverVisitFact(fact,pages,policy);
      if(next!==fact)recovered=true;
      return next;
    });
  }
  const values=new Map(facts.map(fact=>[fact,publicFactValue(fact,pages)]));
  const supported=facts.filter(fact=>{
    if(values.get(fact)===null)return false;
    const home=pageAddress(fact.home),source=pageAddress(fact.sourceUrl);
    return policy!=='official_sites'||!!home&&host(home)===host(source);
  });
  const missing=facts.filter(fact=>!supported.includes(fact));
  const verifiedLines=supported.map(f=>f.entity+' · '+f.field + ': ' + values.get(f) + ' (' + f.sourceUrl + ')');
  if(checkBooking&&/官网|official.{0,20}(?:link|site)/i.test(assignment)){
    const homeLinks=new Map<string,string>();
    for(const fact of facts){
      const home=pageAddress(fact.home);
      if(!home||homeLinks.has(fact.entity))continue;
      const linked=Array.from(pages.links.values()).some(anchors=>[...anchors.keys()].some(url=>host(url)===host(home)));
      if(linked||[...pages.visited].some(url=>host(url)===host(home)))homeLinks.set(fact.entity,home);
    }
    for(const [entity,url] of homeLinks)verifiedLines.push(entity+' · Official website: '+url);
  }
  if(facts.length&&!missing.length){
    // Keep the source's polarity even if the draft says the opposite. This
    // applies to visit-policy lookups; ordinary free-text tasks keep their form.
    if(accepted&&checkBooking)return {...decision,message:verifiedLines.join('\n'),evidenceComplete:true};
    if(accepted&&simpleVenue){
      const message=venueRecommendation(assignment,supported,values);
      if(message)return {...decision,message,evidenceComplete:true};
    }
    if(accepted&&ratingClaim.test(decision.message))return {...decision,message:venueRecommendation(assignment,supported,values)??verifiedLines.join('\n'),evidenceComplete:true};
    if(checkBooking&&recovered)return {...decision,message:verifiedLines.join('\n')};
    return null;
  }
  const homes=[...new Set(missing.map(f=>pageAddress(f.home)).filter(Boolean).map(address=>new URL('/',address).href))];
  const sameSite=(url:string)=>homes.some(home=>host(home)===host(url));
  const fresh=(url:string)=>{
    if(!url||pages.visited.has(url))return false;
    const target=new URL(url);
    return ![...pages.blocked].some(address=>{const failed=new URL(address);return failed.origin===target.origin&&failed.pathname===target.pathname;});
  };
  const available=context.tools.some(tool=>tool.name==='browser.open')&&!(context.task.turns>=context.task.maxTurns-3);
  const subjects=[...new Set(missing.map(f=>f.entity))].slice(0,3).join(', ');
  const open=(url:string):Decision=>({...decision,kind:'tool',message:subjects?'Verify information about '+subjects:'Check another public source',toolName:'browser.open',argsJson:JSON.stringify({url})});
  const linked=(url:string)=>Array.from(pages.links).some(([page,anchors])=>sameSite(page)&&anchors.has(url));
  if(simpleVenue&&available&&policy!=='exact_pages'){
    // Prefer the identified shop's own navigation to another site's directory.
    // Attempt at most the first contact/location page and first about page.
    for(const subject of new Set(missing.map(f=>f.entity))){
      const home=observedMerchantHome(subject,pages);
      if(!home)continue;
      const navigation=[...pages.links.get(home)??[]].filter(([url])=>new URL(url).origin===new URL(home).origin);
      for(const label of [/^(?:contact(?: us)?|find us|(?:our )?location|visit(?: us)?|联系我们|到店路线)$/i,/^(?:about(?: us)?|our story|关于我们|关于本店)$/i]){
        const target=navigation.find(([,text])=>label.test(text.trim()))?.[0];
        if(!target||!fresh(target))continue;
        const path=new URL(target).pathname.replace(/\/$/,'');
        if([...pages.visited].some(url=>host(url)===host(home)&&new URL(url).pathname.replace(/\/$/,'')===path))continue;
        return open(target);
      }
    }
    // Public directories often label every merchant link "Visit Website".
    // Prefer the known merchant host, then distinctive name words in the host.
    const words=missing.map(f=>f.entity.toLowerCase().match(/[a-z]{3,}/g)?.filter(
      w=>!['the','and','company','bookshop','bookstore','restaurant','cafe','shop','books','ltd'].includes(w)
    )??[]);
    const sites=[...pages.links.values()].flatMap(anchors=>[...anchors]).filter(([url,label])=>
      fresh(url)&&/website|official site|官网/i.test(label));
    const target=sites.find(([url])=>sameSite(url))??sites.find(([url])=>{
      const domain=new URL(url).hostname.split('.').slice(0,-1).join('');
      return words.some(name=>name.length>=2&&name.every(word=>domain.includes(word)));
    });
    if(target)return open(target[0]);
  }
  const suggested=check?.toolName==='browser.open'?pageAddress(JSON.parse(check.argsJson)?.url):'';
  if(available&&fresh(suggested)&&policy!=='exact_pages'&&sameSite(suggested)&&linked(suggested))return open(suggested);
  if(available&&policy!=='exact_pages'){
    // Only derive a fallback from an institution the researcher actually tried.
    // A denied path is skipped; its distinct public homepage may expose the
    // visit/contact/FAQ page in the same navigation a person would use.
    for(const home of homes){
      if(fresh(home)&&[...pages.visited].some(url=>host(url)===host(home)))return open(home);
    }
  }
  if(available&&check?.toolName==='browser.open'){
    if(fresh(suggested)){
      const named=context.task.prompt.includes(suggested);
      if(policy==='open_public'||named||policy==='official_sites'&&sameSite(suggested))return open(suggested);
    }
  }
  if(available&&policy!=='exact_pages'){
    for(const [page,anchors] of pages.links){
      if(!sameSite(page))continue;
      for(const [url,label] of anchors){
        if(fresh(url)&&sameSite(url)&&/\b(faq|plan your visit|visiting|visit|opening (hours|times)|admission|booking|tickets|prices|eligibility|requirements|policies|services)\b/i.test(label))return open(url);
      }
    }
  }
  const pending=missing.map(f=>f.entity+' — '+f.field);
  const failedSources=new Map([...pages.unavailable].map(([url,reason])=>[host(url),reason]));
  const sourceDetails=[...failedSources].slice(0,4).map(([name,reason])=>name+' ('+reason+')').join(', ');
  const summary=pending.length?'Unconfirmed: '+pending.join(', ')+'.':
    'No source has confirmed the requested details. '+(sourceDetails?'Sources checked: '+sourceDetails+'.':'');
  // An unverified free-form draft must never reintroduce a missing booking
  // claim into the verified partial answer.
  const unverifiedContact=missing.some(f=>/电话|phone|地址|address/i.test(f.field));
  const safePartial=checkBooking||ratingRequested||unverifiedContact||ratingClaim.test(partialDelivery??'')?null:partialDelivery;
  return partialResearch(decision,context,summary,[...verifiedLines,safePartial].filter(Boolean).join('\n'));
}
