import { afterEach, expect, it, vi } from 'vitest';
import { advanceTask } from '../lib/engine';
import { seedWorkspace } from '../lib/seed';
import { createStore } from '../lib/store';
import { stamp, type ActionRecord, type Artifact, type Message, type Task } from '../lib/types';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each([
  { assignment: 'Save the record and return its file ID', expected: 'running' },
  { assignment: 'Save the record, read it back to confirm its contents, and return its file ID', expected: 'failed' },
])('passes file IDs as attachments and checks the actual assignment: $assignment', async ({assignment, expected}) => {
  vi.stubEnv('OPENAI_API_KEY', 'fixture');
  vi.stubEnv('OPENAI_BASE_URL', 'https://model.example.test/v1');
  vi.stubEnv('ROOST_MODEL', 'fixture');
  const store = await createStore({ dataDir: 'memory://' });
  try {
    await seedWorkspace(store, 'u');
    const task: Task = {
      ...stamp('u', 'handoff-task'), roomId: 'u-welcome', requestId: 'test',
      prompt: 'Ask Files to save the record, then tell me the result.', status: 'running',
      stack: [
        { agentId: 'u-research', assignment: 'Ask Files to organise the record and summarise the result' },
        { agentId: 'u-files', assignment, input: { summary: 'Reference material', facts: [], artifactIds: ['shared', 'missing'] } },
      ],
      turns: 2, maxTurns: 10, cancelRequested: false, evaluation: true,
    };
    await store.put('task', task);
    for (const [id, owner, role, taskId] of [
      ['created', 'u', 'u-files', task.id], ['shared', 'u', 'u-research', 'old'],
      ['other-role', 'u', 'u-calendar', task.id], ['old-file', 'u', 'u-files', 'old'],
      ['other-owner', 'another', 'u-files', task.id],
    ]) {
      await store.put<Artifact>('artifact', {
        ...stamp(owner, id), agentId: role, taskId, name: id + '.txt', path: id + '.txt',
        size: 8, mimeType: 'text/plain',
      });
    }
    await store.put<ActionRecord>('action', {
      ...stamp('u', 'write-1'), taskId: task.id, state: 'completed',
      action: { id: 'write-1', agentId: 'u-files', name: 'file.write', args: {path: 'created.txt', content: 'Save record'} },
      result: {ok: true, output: {path: 'created.txt', size: 12}, artifactIds: ['created']},
    });
    const prompts: {review: boolean; data: Record<string, unknown>}[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      const review = !!body.response_format.json_schema.schema.properties.accepted;
      const data = JSON.parse(body.messages.find((m: {role: string}) => m.role === 'user').content);
      prompts.push({ review, data });
      const attached = Array.isArray(data['replyAttachments']) && data['replyAttachments'].some((a: {id: string}) => a.id === 'created');
      const actions = data['taskActions'] as {tool: string; ok: boolean}[];
      const readMissing = assignment.includes('read it back') && !actions.some(a => a.tool === 'file.read' && a.ok);
      const accepted = attached && actions.some(a => a.tool === 'file.write' && a.ok) && !readMissing;
      const output = review ? { accepted, reason: readMissing ? 'File was not read back' : accepted ? 'Returned' : 'Draft lacks a delivery ID', check: null, replanReason: null } :
        { kind: 'reply', message: 'Saved the record and attached the file.', toolName: null, argsJson: null, targetAgentId: null, deliverable: null, wakeAt: null };
      return Response.json({ id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(output) }, finish_reason: 'stop' }] });
    }));
    await advanceTask(store, 'u', task.id);
    const review = prompts.find(p => p.review)!.data;
    expect(review['replyAttachments']).toEqual(expect.arrayContaining([
      { id: 'created', path: 'created.txt' }, { id: 'shared', path: 'shared.txt' },
    ]));
    expect(review['replyAttachments']).toHaveLength(2);
    const parent = (await store.get<Task>('task', task.id, 'u'))!;
    expect(parent.status).toBe(expected);
    if (expected === 'failed') {
      expect(parent.error).toContain('File was not read back');
      expect(parent.stack.at(-1)?.agentId).toBe('u-files');
      return;
    }
    expect(parent.stack.map(frame => frame.agentId)).toEqual(['u-research']);
    expect(parent.stack[0].input?.artifactIds.sort()).toEqual(['created', 'shared']);
    const reply = (await store.list<Message>('message', 'u')).find(m => m.role === 'assistant')!;
    expect(reply.attachments?.sort()).toEqual(['created', 'shared']);
    expect(reply.content).toBe('Saved the record and attached the file.');
  } finally { await store.close(); }
});
