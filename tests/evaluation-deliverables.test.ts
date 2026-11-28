import { describe, expect, it } from 'vitest';
import { checkDeliverables } from '../lib/evaluation-deliverables';
import { liveCases, scoreLiveCase } from '../lib/evaluation';
import { stamp, type ActionRecord, type Task, type Trace } from '../lib/types';

function action(id:string,name:string,args:Record<string,unknown>,output:unknown):ActionRecord {
  return {...stamp('eval-test',id),taskId:'t',action:{id,name,args,agentId:'eval-test-files'},state:'completed',result:{ok:true,output}};
}
const file = {path:'summary.csv',agentSlug:'files',readBack:true,
  csv:{header:['item','cost'],rows:[['Rail, return','10.00'],['Lunch','5.00']]}};
const content='\uFEFFitem,cost\r\nLunch,5.00\r\n"Rail, return",10.00\r\n';
const write=action('w','file.write',{path:file.path,content},{path:file.path,written:true});
const read=action('r','file.read',{path:file.path},{path:file.path,content});
function check(items:ActionRecord[]) {
  const events:Trace[]=items.map((item,sequence)=>({
    ...stamp('eval-test','event-'+sequence),taskId:'t',roomId:'room',sequence,
    type:'tool_result',summary:'confirmed',data:{actionId:item.id},
  }));
  return checkDeliverables({files:[file]},'',[...items].reverse(),events);
}

it('scores the final written CSV and a later readback, regardless of row order or normal CSV quoting',()=>{
  expect(check([write,read])).toEqual([]);
  expect(check([read,write])).not.toEqual([]);
  expect(check([write,{...read,result:{ok:true,output:{content:'stale'}}}])).not.toEqual([]);
  expect(check([write,read,action('del','file.delete',{path:file.path},{deleted:true})])).not.toEqual([]);
  const extra=content+'Lunch,5.00\r\n';
  expect(check([action('w2','file.write',{path:file.path,content:extra},{path:file.path}),action('r2','file.read',{path:file.path},{content:extra})])).not.toEqual([]);
});
it('checks business answers and the observed official page instead of accepting a quoted source URL alone',()=>{
  const url='https://official.example/guide';
  const rubric={answerPatterns:['42'],pages:[{url,textPatterns:['blue guide']}]};
  const observed=action('b','browser.open',{url},{url,title:'Blue Guide',text:'Body',navigation:{httpStatus:200}});
  expect(checkDeliverables(rubric,'42',[observed],[])).toEqual([]);
  expect(checkDeliverables(rubric,'41',[observed],[])).not.toEqual([]);
  expect(checkDeliverables(rubric,'42 '+url,[],[])).not.toEqual([]);
  expect(checkDeliverables(rubric,'42',[{...observed,result:{ok:true,output:{url,title:'Blue Guide',navigation:{httpStatus:403}}}}],[])).not.toEqual([]);
});
it('accepts equivalent explicit time zones and rejects a wrong instant',()=>{
  const item=liveCases.find(c=>c.expected.outputs?.some(v=>v.instant))!;
  const one={...item,expected:{statuses:['completed'] as Task['status'][],outputs:[{tool:'calendar.create',field:'dueAt',instant:'2031-07-07T14:55:00Z'}]}};
  const task={...stamp('eval-test','t'),stack:[],status:'completed',result:'Added'} as unknown as Task;
  const score=(dueAt:string)=>scoreLiveCase(one,{task,actions:[action('c','calendar.create',{},{dueAt})],events:[],messages:[]}).passed;
  expect(score('2031-07-07T15:55:00+01:00')).toBe(true);
  expect(score('2031-07-07T15:55:00Z')).toBe(false);
});

describe('English practical evaluation wording',()=>{
  function answerErrors(id:string,answer:string) {
    const item=liveCases.find(c=>c.id===id)!;
    const {answerPatterns,answerExcludes}=item.expected;
    return checkDeliverables({answerPatterns,answerExcludes},answer,[],[]);
  }
  it('ties each distance and the recommendation to the correct attraction',()=>{
    const id='practical-greenwich-walk-limit';
    const item=liveCases.find(c=>c.id===id)!;
    const sources=item.expected.pages!.map(p=>p.url).join('\n');
    const distances='Cutty Sark, 160 metres\nNational Maritime Museum, 600 metres\n';
    expect(answerErrors(id,distances+'I recommend Cutty Sark.\n'+sources)).toEqual([]);
    expect(answerErrors(id,'Cutty Sark, 600 metres\nNational Maritime Museum, 160 metres\nI recommend Cutty Sark.\n'+sources)).not.toEqual([]);
    expect(answerErrors(id,distances+'I do not recommend Cutty Sark.\n'+sources)).not.toEqual([]);
    expect(answerErrors(id,distances+sources)).not.toEqual([]);
  });
  it('requires the English accessible names and checks both local start times',()=>{
    const id='practical-accessible-checkout-images';
    const item=liveCases.find(c=>c.id===id)!;
    const markup='<img src="pattern.svg" alt="">\n<button><img alt="Print this page" src="print.svg"></button>\n'+item.expected.pages!.map(p=>p.url).join('\n');
    expect(answerErrors(id,markup)).toEqual([]);
    expect(answerErrors(id,markup.replace('Print this page','Printer icon'))).not.toEqual([]);
    const meeting='practical-transatlantic-design-review';
    expect(answerErrors(meeting,'London: 2:15 p.m.\nNew York: 10:15 a.m.')).toEqual([]);
    expect(answerErrors(meeting,'London: 10:15\nNew York: 14:15')).not.toEqual([]);
  });
  it('checks the supplier decision, remaining seats and interview option in English',()=>{
    expect(answerErrors('practical-supplier-packs','Choose Bracken, total £109.20')).toEqual([]);
    expect(answerErrors('practical-supplier-packs','Choose Cinder, total £109.20')).not.toEqual([]);
    expect(answerErrors('practical-workshop-waitlist','Morning: 0 seats, Afternoon: 1 seat')).toEqual([]);
    expect(answerErrors('practical-workshop-waitlist','Morning: 1 seat, Afternoon: 0 seats')).not.toEqual([]);
    expect(answerErrors('practical-interview-route-choice','Option B, a total of £32.50, 09:46, 14 minutes early.')).toEqual([]);
    expect(answerErrors('practical-interview-route-choice','Option B or option A, a total of £32.50, 09:46, 14 minutes early.')).not.toEqual([]);
  });
});
