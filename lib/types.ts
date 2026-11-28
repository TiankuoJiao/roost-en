import type { LearnedSkillProof,SkillParameter } from './skill-contract';
export interface Entity { id: string; ownerId: string; createdAt: string; updatedAt: string }
export interface Agent extends Entity {
  name: string; slug: string; role: string; instructions: string; color: string;
  enabled: boolean; model?: string; tools: string[]; sandboxId?: string;
}
export interface Room extends Entity { name: string; agentIds: string[]; archived: boolean }
export interface Message extends Entity {
  roomId: string; role: 'user'|'assistant'|'system'|'tool'; content: string;
  agentId?: string; taskId?: string; attachments?: string[];
}
export interface Deliverable { summary: string; artifactIds: string[]; facts: string[] }
export interface Frame { agentId: string; assignment: string; input?: Deliverable }
export type TaskStatus = 'queued'|'running'|'waiting_approval'|'waiting_time'|'completed'|'failed'|'cancelled'|'uncertain';
export interface Task extends Entity {
  roomId: string; requestId: string; prompt: string; status: TaskStatus;
  stack: Frame[]; turns: number; maxTurns: number; result?: string; error?: string;
  pendingAction?: ToolAction; approvalId?: string; wakeAt?: string;
  cancelRequested: boolean; evaluation: boolean; startedAt?: string; completedAt?: string;
  manualMinutes?: number; activeMilliseconds?: number;
  learnSkills?: boolean;
}
export interface ToolAction { id: string; name: string; args: Record<string, unknown>; agentId: string }
export interface ToolResult { ok: boolean; output: unknown; uncertain?: boolean; artifactIds?: string[] }
export type PermissionScope = 'once'|'session'|'permanent';
export interface Approval extends Entity {
  taskId: string; roomId: string; agentId: string; action: ToolAction; fingerprint: string;
  reason: string; status: 'pending'|'approved'|'denied'|'expired'; scope?: PermissionScope;
  decidedAt?: string;
}
export interface Grant extends Entity {
  agentId: string; roomId?: string; tool: string; resource: string; fingerprint?: string;
  scope: PermissionScope; actionId?: string; revoked: boolean; consumedBy?: string;
}
export interface ActionRecord extends Entity {
  taskId: string; action: ToolAction; state: 'prepared'|'started'|'completed'|'uncertain';
  result?: ToolResult; claimToken?: string;
}
export interface Trace extends Entity {
  taskId: string; roomId: string; agentId?: string; sequence: number;
  type: 'queued'|'turn'|'handoff'|'return'|'tool_start'|'tool_result'|'approval'|'memory'|'waiting'|'completed'|'failed'|'cancelled'|'recovered';
  summary: string; data: Record<string, unknown>;
}
export interface Artifact extends Entity {
  agentId: string; taskId?: string; name: string; path: string; mimeType: string; size: number;
}
export interface Memory extends Entity {
  agentId?: string; roomId?: string; kind: 'episodic'|'semantic'|'procedural';
  content: string; sourceIds: string[]; importance: number; accessCount: number;
  lastAccessedAt?: string; archived: boolean; day: string; embeddingModel?: string;
  skill?: {name: string; description: string; script: string; language: 'python'|'javascript'|'shell'; approved: boolean;
    runtime?:'isolated-json-v1';parameters?:SkillParameter[];inputDescription?:string;outputDescription?:string;
    exampleInput?:Record<string,unknown>;learned?:LearnedSkillProof};
}
export interface CalendarItem extends Entity {
  roomId: string; agentId: string; title: string; description: string; dueAt: string;
  status: 'scheduled'|'completed'|'cancelled'; taskId?: string;
}
export interface McpConnection extends Entity {
  name: string; url: string; enabled: boolean; headers?: Record<string,string>; allowedTools: string[];
}
export interface EvaluationResult extends Entity {
  mode: 'contract'|'live'; total: number; passed: number;
  taskCompletionRate: number|null; toolSuccessRate: number|null; handoffAccuracy: number|null;
  cases: {id: string; category: string; passed: boolean; detail: string; taskId?: string; prompt?: string; answer?: string}[];
}
export type EntityKind = 'agent'|'room'|'message'|'task'|'approval'|'grant'|'action'|'trace'|'artifact'|'memory'|'calendar'|'mcp'|'evaluation'|'outbox'|'settings'|'skill_learning';
export interface StoreGuard {leaseId:string;ownerId:string;token:string;fence:number}
export class LeaseLostError extends Error {
  constructor(){super('Another worker took over this task. This execution has stopped.');this.name='LeaseLostError';}
}
export interface Store {
  get<T extends Entity>(kind: EntityKind, id: string, ownerId: string): Promise<T|null>;
  list<T extends Entity>(kind: EntityKind, ownerId: string): Promise<T[]>;
  put<T extends Entity>(kind: EntityKind, entity: T): Promise<T>;
  remove(kind: EntityKind, id: string, ownerId: string): Promise<void>;
  mutate<T extends Entity>(kind: EntityKind, id: string, ownerId: string, fn: (value: T|null) => T|null): Promise<T|null>;
  /** Every write on this view atomically checks the current durable lease. */
  withGuard?(guard:StoreGuard):Store;
  close(): Promise<void>;
}
export function stamp(ownerId: string, id: string): Entity {
  const now = new Date().toISOString(); return {id, ownerId, createdAt: now, updatedAt: now};
}
