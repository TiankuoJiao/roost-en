import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { proposeSkill, reviewSkill } from '../lib/skill-learning-model';
import type { SkillProposal, SkillSource } from '../lib/skill-contract';
import type { Store } from '../lib/types';

const source:SkillSource={
  taskId:'completed-task',agentId:'file-agent',
  prompt:'Multiply the numbers in the given array by the supplied factor, retaining order.',
  result:'Multiplied [2, 4] by 3 to obtain [6, 12].',
  actions:[{id:'receipt-1',tool:'script.run',args:{values:[2,4],factor:3},output:{values:[6,12]}}],
};
const proposal:SkillProposal={
  reusable:true,reason:'The receipts show a reusable element-wise numerical transformation.',name:'scale_values',description:'Multiply an array of numbers by a factor.',
  inputDescription:'An object with a finite number array called values and a finite numeric factor. The array may be empty.',
  outputDescription:'Return {"values": number[]}. Each value is the corresponding input multiplied by factor. An empty input array returns an empty array.',
  parameters:[{name:'values',type:'array',description:'Array of finite numbers to transform.',required:true},{name:'factor',type:'number',description:'Multiplier.',required:true}],
  script:'export function run(input) { /* SCRIPT_ONLY_MARKER */ return {values:input.values.map(value=>value*input.factor)}; }',
  tests:[{name:'EXAMPLE_ONLY_MARKER',inputJson:'{"values":[3,7],"factor":2}',expectedJson:'{"values":[6,14]}'},{name:'Zero factor',inputJson:'{"values":[5,-2],"factor":0}',expectedJson:'{"values":[0,0]}'}],
};
const review={accepted:true,reason:'The contract captures the deterministic operation and its justified parameters.',tests:[
  {name:'Different normal parameters',inputJson:'{"values":[-3,1.5],"factor":-2}',expectedJson:'{"values":[6,-3]}'},
  {name:'Empty array boundary',inputJson:'{"values":[],"factor":7}',expectedJson:'{"values":[]}'},
]};
const inputEnvelope={type:'object',properties:{values:{type:'array',description:proposal.parameters[0].description,items:{}},factor:{type:'number',description:proposal.parameters[1].description}},required:['values','factor'],additionalProperties:false};
const settings={id:'model-owner',ownerId:'owner',createdAt:'2026-01-01',updatedAt:'2026-01-01',model:'configured-test-model',baseUrl:'https://model.example.test/v1',embeddingModel:'unused'};
const get=vi.fn(async()=>settings);
const store={get} as unknown as Store;
type RequestRecord={url:string;body:any;signal:AbortSignal|null|undefined;headers:Headers};

function completion(value:unknown){
  return Response.json({id:'skill-test',object:'chat.completion',created:1,model:settings.model,
    choices:[{index:0,message:{role:'assistant',content:JSON.stringify(value)},finish_reason:'stop'}],
    usage:{prompt_tokens:20,completion_tokens:20,total_tokens:40}});
}
function transport(answer:unknown|((request:RequestRecord,index:number)=>Response)){
  const requests:RequestRecord[]=[];
  vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,options?:RequestInit)=>{
    const request={url:String(url),body:JSON.parse(String(options?.body)),signal:options?.signal,headers:new Headers(options?.headers)};
    requests.push(request);
    request.signal?.throwIfAborted();
    return typeof answer==='function'?answer(request,requests.length):completion(answer);
  }));
  return requests;
}
function payload(request:RequestRecord){return JSON.parse(request.body.messages.find((message:any)=>message.role==='user').content);}
beforeEach(()=>{vi.stubEnv('OPENAI_API_KEY','test-key');get.mockClear();});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();vi.restoreAllMocks();});

it('Uses the owner’s configured model, strict schema and bounded requests',async()=>{
  const requests=transport(proposal);
  expect(await proposeSkill(store,'owner',source)).toEqual(proposal);
  expect(get).toHaveBeenCalledWith('settings','model-owner','owner');
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('https://model.example.test/v1/chat/completions');
  expect(requests[0].headers.get('authorization')).toBe('Bearer test-key');
  const body=requests[0].body;
  expect(body.model).toBe(settings.model);
  expect(body.response_format.type).toBe('json_schema');
  expect(body.response_format.json_schema.strict).toBe(true);
  expect(body.response_format.json_schema.schema.required).toEqual(expect.arrayContaining(['reusable','reason','script','parameters','tests','outputDescription']));
  expect(body.response_format.json_schema.schema.additionalProperties).toBe(false);
  expect(body.response_format.json_schema.schema.properties.parameters.items.properties.type.enum).toEqual(['string','number','boolean','array','object']);
  expect(body.max_tokens).toBeGreaterThan(0);
  expect(body.max_tokens).toBeLessThanOrEqual(8000);
  expect(requests[0].signal).toBeInstanceOf(AbortSignal);
  expect(payload(requests[0]).source).toEqual(source);
});

it('Sends only source and allowed contract fields to the independent reviewer',async()=>{
  const requests=transport((request:RequestRecord)=>completion(request.body.response_format.json_schema.schema.properties.reusable?proposal:review));
  const generated=await proposeSkill(store,'owner',source);
  expect(await reviewSkill(store,'owner',source,generated)).toEqual(review);
  expect(requests).toHaveLength(2);
  const independent=requests[1];
  expect(independent.body.messages.map((message:any)=>message.role)).toEqual(['system','user']);
  expect(independent.body.response_format.type).toBe('json_schema');
  expect(independent.body.response_format.json_schema.strict).toBe(true);
  expect(independent.body.response_format.json_schema.schema.required).toEqual(expect.arrayContaining(['accepted','reason','tests']));
  expect(independent.body.max_tokens).toBeGreaterThan(0);
  expect(independent.body.max_tokens).toBeLessThanOrEqual(6000);
  expect(independent.signal).toBeInstanceOf(AbortSignal);
  const sent=payload(independent);
  const {script,tests,...contract}=proposal;
  expect(sent).toEqual({source,contract,inputEnvelope});
  expect(JSON.stringify(independent.body.messages)).not.toContain('SCRIPT_ONLY_MARKER');
  expect(JSON.stringify(independent.body.messages)).not.toContain('EXAMPLE_ONLY_MARKER');
  expect(JSON.stringify(independent.body.messages)).not.toContain(tests[0].inputJson);
  expect(JSON.stringify(independent.body.messages)).not.toContain(script);
});

it('Preserves a non-reusable decision without inventing code or tests',async()=>{
  const declined={...proposal,reusable:false,reason:'A one-time explanation contains no deterministic transformation to parameterize.',name:'',description:'',inputDescription:'',outputDescription:'',parameters:[],script:'',tests:[]};
  transport(declined);
  expect(await proposeSkill(store,'owner',source)).toEqual(declined);
});

it('Rejects a generalization unsupported by the source',async()=>{
  const rejected={accepted:false,reason:'The contract added a currency conversion absent from the original task.',tests:[]};
  transport(rejected);
  expect(await reviewSkill(store,'owner',source,proposal)).toEqual(rejected);
});

it.each(['proposal','review'] as const)('Propagates invalid structured %s outputs',async kind=>{
  const requests=transport(kind==='proposal'?{...proposal,parameters:[{...proposal.parameters[0],type:'executable'}]}:{accepted:true,reason:'Missing tests'});
  const result=kind==='proposal'?proposeSkill(store,'owner',source):reviewSkill(store,'owner',source,proposal);
  await expect(result).rejects.toThrow();
  expect(requests).toHaveLength(1);
});

it.each(['proposal','review'] as const)('Propagates a server-side %s refusal',async kind=>{
  const requests=transport(()=>Response.json({error:{message:'model permission denied',type:'invalid_request_error'}},{status:400}));
  const result=kind==='proposal'?proposeSkill(store,'owner',source):reviewSkill(store,'owner',source,proposal);
  await expect(result).rejects.toThrow('model permission denied');
  expect(requests).toHaveLength(1);
});

it('Does not treat a model refusal as a reusable skill',async()=>{
  const requests=transport(()=>Response.json({id:'refusal',object:'chat.completion',created:1,model:settings.model,
    choices:[{index:0,message:{role:'assistant',content:null,refusal:'Cannot produce a skill'},finish_reason:'stop'}]}));
  await expect(proposeSkill(store,'owner',source)).rejects.toThrow();
  expect(requests).toHaveLength(1);
});

it('Retries a transient model failure once before propagating the final error',async()=>{
  const requests=transport(()=>Response.json({error:{message:'temporarily unavailable',type:'server_error'}},{status:500}));
  await expect(proposeSkill(store,'owner',source)).rejects.toThrow();
  expect(requests).toHaveLength(2);
});

it('Reports a missing model connection without sending a request',async()=>{
  vi.stubEnv('OPENAI_API_KEY','');
  const requests=transport(proposal);
  await expect(proposeSkill(store,'owner',source)).rejects.toThrow('Connect a model provider');
  expect(requests).toHaveLength(0);
});

it('Applies independent timeouts to generation and review',async()=>{
  const timeouts=vi.spyOn(AbortSignal,'timeout').mockImplementation(()=>AbortSignal.abort(new Error('model timeout')));
  transport(proposal);
  await expect(proposeSkill(store,'owner',source)).rejects.toThrow();
  await expect(reviewSkill(store,'owner',source,proposal)).rejects.toThrow();
  expect(timeouts.mock.calls.map(([milliseconds])=>milliseconds)).toEqual([120000,90000]);
});

const invalidCases=[
  {label:'malformed JSON',inputJson:'{broken',field:'inputJson'},
  {label:'root array',inputJson:'[1,2]',field:'inputJson'},
  {label:'missing parameter',inputJson:'{"values":[]}',field:'inputJson'},
  {label:'wrong parameter type',inputJson:'{"values":[],"factor":"2"}',field:'inputJson'},
  {label:'unexpected parameter',inputJson:'{"values":[],"factor":2,"extra":true}',field:'inputJson'},
  {label:'invalid expected JSON',expectedJson:'not-json',field:'expectedJson'},
  {label:'nonfinite expected number',expectedJson:'{"value":1e999}',field:'expectedJson'},
];
for(const kind of ['proposal','review'] as const){
  it.each(invalidCases)(`${kind} repairs $label once using explicit format errors`,async invalid=>{
    const correct=kind==='proposal'?proposal:review;
    const previous={...correct,tests:correct.tests.map((test,index)=>index?test:{...test,...('inputJson' in invalid?{inputJson:invalid.inputJson}:{expectedJson:invalid.expectedJson})})};
    const requests=transport((_request:RequestRecord,index:number)=>completion(index===1?previous:correct));
    const result=kind==='proposal'?await proposeSkill(store,'owner',source):await reviewSkill(store,'owner',source,proposal);
    expect(result).toEqual(correct);
    expect(requests).toHaveLength(2);
    expect(requests[1].body.response_format.json_schema.strict).toBe(true);
    expect(payload(requests[1]).repair).toEqual({errors:expect.arrayContaining([expect.stringContaining(`tests[0].${invalid.field}`)]),previousOutput:previous});
    expect(payload(requests[1]).inputEnvelope).toEqual(inputEnvelope);
  });

  it(`${kind} rejects a second malformed response without wrapping arrays or retrying again`,async()=>{
    const correct=kind==='proposal'?proposal:review;
    const invalid={...correct,tests:correct.tests.map(test=>({...test,inputJson:'[]'}))};
    const requests=transport(invalid);
    const result=kind==='proposal'?proposeSkill(store,'owner',source):reviewSkill(store,'owner',source,proposal);
    await expect(result).rejects.toThrow(/tests\[0\]\.inputJson/);
    expect(requests).toHaveLength(2);
    expect(payload(requests[1]).repair.previousOutput.tests[0].inputJson).toBe('[]');
  });
}

it('review repair remains independent and uses the parameter object envelope despite a misleading description',async()=>{
  const contract={...proposal,inputDescription:'The input is an array of objects.'};
  const previous={...review,tests:review.tests.map(test=>({...test,inputJson:'[]'}))};
  const requests=transport((_request:RequestRecord,index:number)=>completion(index===1?previous:review));
  expect(await reviewSkill(store,'owner',source,contract)).toEqual(review);
  expect(requests).toHaveLength(2);
  for(const request of requests){
    const sent=payload(request);
    expect(sent.inputEnvelope).toEqual(inputEnvelope);
    expect(sent.contract).not.toHaveProperty('script');
    expect(sent.contract).not.toHaveProperty('tests');
    expect(JSON.stringify(request.body)).not.toContain('SCRIPT_ONLY_MARKER');
    expect(JSON.stringify(request.body)).not.toContain('EXAMPLE_ONLY_MARKER');
    expect(request.body.messages.map((message:any)=>message.role)).toEqual(['system','user']);
  }
  expect(payload(requests[1]).repair.previousOutput).toEqual(previous);
  expect(Object.keys(payload(requests[1]).repair).sort()).toEqual(['errors','previousOutput']);
});

it('generation and review preserve legal special string keys and require object input envelopes',async()=>{
  const requests=transport((request:RequestRecord)=>completion(request.body.response_format.json_schema.schema.properties.reusable?proposal:review));
  await proposeSkill(store,'owner',source);
  await reviewSkill(store,'owner',source,proposal);
  const generationSystem=requests[0].body.messages[0].content;
  const reviewSystem=requests[1].body.messages[0].content;
  expect(generationSystem).toContain('Map');
  expect(generationSystem).toContain('Object.create(null)');
  for(const system of [generationSystem,reviewSystem]){
    expect(system).toContain('__proto__');
    expect(system).toContain('hasOwnProperty');
    expect(system).toContain('top-level');
    expect(system).toContain('inputDescription');
  }
});
