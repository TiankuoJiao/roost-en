import { getStore } from './store';
import { appendTrace } from './engine';
import { publicError } from './auth';
import { recordEpisode } from './memory';
import { stamp,type CalendarItem,type Message,type Room,type Store,type Task } from './types';

export async function deliverReminder(store:Store,ownerId:string,id:string,now=new Date()){
  const item=await store.get<CalendarItem>('calendar',id,ownerId);
  if(!item||item.status!=='scheduled')return {delivered:false};
  if(Date.parse(item.dueAt)>now.getTime())return {delivered:false};
  const room=await store.get<Room>('room',item.roomId,ownerId);
  if(!room||room.archived)return {delivered:false};
  const message:Message={...stamp(ownerId,id+'-reminder'),roomId:item.roomId,agentId:item.agentId,role:'assistant',content:`Reminder: ${item.title}\n${item.description}\nScheduled time: ${item.dueAt}`};
  await store.mutate<Message>('message',message.id,ownerId,old=>old??message);
  await recordEpisode(store,{ownerId,roomId:item.roomId,agentId:item.agentId,content:message.content,sourceIds:[message.id]});
  await store.mutate<CalendarItem>('calendar',id,ownerId,old=>old?.status==='scheduled'?{...old,status:'completed',updatedAt:now.toISOString()}:old);
  return {delivered:true,messageId:message.id};
}
export async function failTask(ownerId:string,taskId:string,error:Error,store?:Store){
  const database=store??await getStore();
  const task=await database.mutate<Task>('task',taskId,ownerId,old=>old&&!['completed','cancelled','uncertain'].includes(old.status)?{...old,status:'failed',error:publicError(error),updatedAt:new Date().toISOString()}:old);
  if(task?.status==='failed')await appendTrace(database,task,'failed','Task did not complete after retrying',{reason:task.error},'failed-'+task.turns);
}
