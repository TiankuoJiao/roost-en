import { stamp, type Agent, type Room, type Store } from './types';
export const DEFAULT_TOOLS=['file.list','file.read','file.write','file.delete','shell.exec','browser.open','browser.snapshot','browser.click','browser.type','browser.screenshot','memory.search','memory.save','calendar.list','calendar.create','skill.run'];
export async function seedWorkspace(store:Store,ownerId:string){
  const defs=[
    ['steward','Coordinator','Task coordination','Clarify the user\'s goal, break it into steps, assign work and combine the results. Give each specialist the information and outcome they need. Avoid repeated handoffs.','#627b57'],
    ['calendar','Calendar','Scheduling and reminders','Plan events, set reminders and check scheduling conflicts. Include a time zone and ask if a necessary time is missing. Create the actual calendar entry before reporting it as scheduled.','#b28754'],
    ['files','Files','Files and documents','Read, organise and create workspace files. Inspect files before changing them and cite their actual paths. Deleting files and running scripts require approval.','#7b77a0'],
    ['research','Research','Research and verification','Find public sources, compare their evidence and cite the pages you open. Distinguish facts from inferences and never invent a visit or a result.','#648a91'],
  ];
  for(const [slug,name,role,instructions,color] of defs){
    const id=ownerId+'-'+slug;
    await store.mutate<Agent>('agent',id,ownerId,old=>old??{...stamp(ownerId,id),name,slug,role,instructions,color,enabled:true,tools:DEFAULT_TOOLS});
  }
  if(!(await store.list<Room>('room',ownerId)).length)await store.mutate<Room>('room',ownerId+'-welcome',ownerId,old=>old??{...stamp(ownerId,ownerId+'-welcome'),name:'My agent workspace',agentIds:defs.map(d=>ownerId+'-'+d[0]),archived:false});
}
