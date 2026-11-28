import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createBroker } from '../sandbox/broker.mjs';
import Docker from 'dockerode';

const token = 'skill-runner-test-token-with-at-least-24-characters';
const scope = createHash('sha256').update(token).digest('hex');
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanup.splice(0).reverse()) await close(); });

// Only trusted test fixtures run locally. Production execution must create a Docker
// container; this adapter exercises the real runner and its Docker boundary together.
function fakeDocker() {
  const records: Array<{ config: Record<string, any>; payload: string; removed: boolean; process?: ChildProcessWithoutNullStreams; input?: Duplex; stream?: Duplex }> = [];
  let removalBlocked = false;
  const remove = async (row: typeof records[number], options: { force: boolean; v?: boolean }) => {
    expect(options.force).toBe(true);
    expect(options.v).toBeUndefined();
    if (removalBlocked) throw Object.assign(new Error('Docker temporarily unavailable'), { statusCode: 503 });
    row.removed = true;
    row.process?.kill();
  };
  const docker = {
    ping: async () => undefined,
    getImage: () => ({ inspect: async () => ({}) }),
    getNetwork: () => ({ inspect: async () => ({ Internal: true }) }),
    listContainers: async () => records.filter(row => !row.removed).map(row => ({ Id: row.config.name, Labels: row.config.Labels })),
    getContainer: (name: string) => ({
      inspect: async () => {
        const row = records.find(record => record.config.name === name);
        if (!row || row.removed) throw Object.assign(new Error('Container does not exist'), { statusCode: 404 });
        return { Config: { Labels: row.config.Labels } };
      },
      remove: async (options: { force: boolean; v?: boolean }) => {
        const row = records.find(record => record.config.name === name);
        if (!row || row.removed) throw Object.assign(new Error('Container does not exist'), { statusCode: 404 });
        await remove(row, options);
      },
    }),
    modem: { dial: vi.fn((options: any, callback: (error: Error | null, value?: Duplex) => void) => {
      const row = records.find(record => options.path === `/containers/${record.config.name}/attach?`)!;
      expect(Buffer.isBuffer(options.file)).toBe(true);
      expect(options.file.length).toBe(0);
      callback(null, options.options._query.stdin ? row.input : row.stream);
    }), demuxStream(stream: Duplex, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream) {
      stream.on('data', (chunk: Buffer) => (chunk[0] === 1 ? stdout : stderr).write(chunk.subarray(1)));
    } },
    createContainer: async (config: Record<string, any>) => {
      const row: typeof records[number] = { config, payload: '', removed: false };
      records.push(row);
      let resolveExit: (state: { StatusCode: number }) => void;
      const exited = new Promise<{ StatusCode: number }>(resolve => { resolveExit = resolve; });
      const input = new Duplex({
        read() {},
        write(chunk, _encoding, done) { row.payload += chunk.toString(); row.process!.stdin.write(chunk, done); },
        final(done) { row.process!.stdin.end(done); },
      });
      const stream = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(new Error('Output attachment must not receive input')); } });
      row.input = input; row.stream = stream;
      return {
        id: config.name,
        attach: async (options: { stdin: boolean }) => options.stdin ? input : stream,
        start: async () => {
          const child = spawn(process.execPath, [fileURLToPath(new URL('../sandbox/skill-runner.mjs', import.meta.url)), '--worker'], { stdio: ['pipe', 'pipe', 'pipe'] });
          row.process = child;
          child.stdout.on('data', chunk => { if (!stream.destroyed) stream.push(Buffer.concat([Buffer.from([1]), chunk])); });
          child.stderr.on('data', chunk => { if (!stream.destroyed) stream.push(Buffer.concat([Buffer.from([2]), chunk])); });
          child.once('close', code => { stream.push(null); resolveExit({ StatusCode: code ?? 137 }); });
          child.once('error', error => stream.destroy(error));
        },
        wait: async () => exited,
        remove: async (options: { force: boolean; v?: boolean }) => remove(row, options),
      };
    },
  };
  return { docker, records, blockRemoval: (blocked: boolean) => { removalBlocked = blocked; } };
}

async function setup() {
  const fixture = fakeDocker();
  const broker = createBroker({ docker: fixture.docker, token });
  await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise(resolve => broker.server.close(() => resolve())));
  const base = `http://127.0.0.1:${(broker.server.address() as { port: number }).port}`;
  const execute = (body: unknown, authenticated = true) => fetch(base + '/skills/execute', {
    method: 'POST', headers: authenticated ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
  });
  return { ...fixture, base, execute, broker };
}

describe('single-use skill execution', () => {
  it('executes async JSON transformations and preserves Unicode across the process boundary', async () => {
    const fixture = await setup();
    const input = { text: 'café🐦é'.repeat(4096), nested: [null, true, 12.25] };
    const response = await fixture.execute({ script: 'export async function run(input) { return { echo: input, count: input.text.length }; }', input });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, output: { echo: input, count: input.text.length } });
    expect(fixture.records).toHaveLength(1);
    expect(fixture.records[0].removed).toBe(true);
    expect(JSON.parse(fixture.records[0].payload)).toEqual({ script: expect.any(String), input });
    expect(fixture.docker.modem.dial).toHaveBeenCalledTimes(2);
  });

  it('creates fresh containers with no network, host mounts, workspace volume, credentials, or privileges', async () => {
    const fixture = await setup();
    for (let i = 0; i < 2; i++) {
      const response = await fixture.execute({ script: 'export function run(input) { return input; }', input: i });
      expect(await response.json()).toEqual({ ok: true, output: i });
    }
    expect(fixture.records[0].config.name).not.toBe(fixture.records[1].config.name);
    for (const { config, removed } of fixture.records) {
      expect(removed).toBe(true);
      expect(config.name).toMatch(/^roost-en-skill-[a-f0-9-]+$/);
      expect(config.User).toBe('10001:10001');
      expect(config.Cmd).toEqual(['/usr/bin/timeout', '--signal=KILL', '6s', 'node', '--max-old-space-size=96', '/app/skill-runner.mjs', '--worker']);
      expect(config.Labels['roost.skill.scope']).toBe(scope);
      expect(Number(config.Labels['roost.skill.expiresAt'])).toBeGreaterThan(Date.now());
      expect(config.NetworkDisabled).toBe(true);
      expect(config.Env).toEqual(['NODE_ENV=production', 'HOME=/tmp', 'TMPDIR=/tmp', 'ROOST_WORKSPACE=']);
      expect(config.HostConfig).toMatchObject({ NetworkMode: 'none', Mounts: [], ReadonlyRootfs: true, Privileged: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], Memory: 134217728, MemorySwap: 134217728, PidsLimit: 32, RestartPolicy: { Name: 'no' }, LogConfig: { Type: 'none' } });
      expect(config.HostConfig.Tmpfs).toEqual({ '/tmp': 'rw,noexec,nosuid,nodev,size=16m,uid=10001,gid=10001,mode=700' });
      expect(config.HostConfig.Binds).toBeUndefined();
    }
  });

  it('binds the autonomous process deadline and expiry label to the requested timeout', async () => {
    const fixture = await setup(), before = Date.now();
    const response = await fixture.execute({ script: 'export function run() { return true; }', input: null, timeoutMs: 750 });
    expect(await response.json()).toEqual({ ok: true, output: true });
    const config = fixture.records[0].config;
    expect(config.Cmd.slice(0, 4)).toEqual(['/usr/bin/timeout', '--signal=KILL', '1.75s', 'node']);
    const expiresAt = Number(config.Labels['roost.skill.expiresAt']);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 1750);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 1750);
  });

  it('sweeps only expired skills from this deployment on startup and subsequent periodic cleanup', async () => {
    const now = Date.now();
    const labels = (expiry: string, deployment = scope, managed = 'skill-once-v1') => ({
      'roost-en.managed': managed, 'roost.skill.scope': deployment, 'roost.skill.expiresAt': expiry,
    });
    const rows = [
      { Id: 'expired-running', Labels: labels(String(now - 1)) },
      { Id: 'expired-exited', Labels: labels(String(now - 1)) },
      { Id: 'active', Labels: labels(String(now + 60000)) },
      { Id: 'other-deployment', Labels: labels(String(now - 1), 'other-project') },
      { Id: 'ordinary-agent', Labels: labels(String(now - 1), scope, 'agent-v1') },
      { Id: 'unlabelled-expiry', Labels: labels('') },
      { Id: 'invalid-expiry', Labels: labels('not-a-deadline') },
      { Id: 'changed-labels', Labels: labels(String(now - 1)) },
    ];
    const removed: string[] = [];
    const docker = {
      listContainers: vi.fn(async () => rows.filter(row => !removed.includes(row.Id))),
      getContainer: (id: string) => ({
        inspect: async () => ({ Config: { Labels: id === 'changed-labels' ? labels(String(now - 1), 'other-project') : rows.find(row => row.Id === id)!.Labels } }),
        remove: async (options: { force: boolean; v?: boolean }) => { expect(options.force).toBe(true); expect(options.v).toBeUndefined(); removed.push(id); },
      }),
    };
    const broker = createBroker({ docker, token });
    await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise(resolve => broker.server.close(() => resolve())));
    await vi.waitFor(() => expect(removed).toEqual(['expired-running', 'expired-exited']));
    expect(docker.listContainers).toHaveBeenCalledWith(expect.objectContaining({ all: true, filters: { label: ['roost-en.managed=skill-once-v1', 'roost.skill.scope=' + scope] } }));
    await broker.stopIdle(now + 60001);
    expect(removed).toEqual(['expired-running', 'expired-exited', 'active']);
  });

  it('retries an orphan cleanup on the periodic sweep after a transient Docker failure', async () => {
    const expiry = Date.now() - 1;
    const labels = { 'roost-en.managed': 'skill-once-v1', 'roost.skill.scope': scope, 'roost.skill.expiresAt': String(expiry) };
    let attempts = 0;
    const docker = {
      listContainers: async () => [{ Id: 'retry-cleanup', Labels: labels }],
      getContainer: () => ({ inspect: async () => ({ Config: { Labels: labels } }), remove: async () => { attempts++; if (attempts === 1) throw new Error('Docker briefly unavailable'); } }),
    };
    const broker = createBroker({ docker, token });
    await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise(resolve => broker.server.close(() => resolve())));
    await vi.waitFor(() => expect(attempts).toBe(1));
    await broker.stopIdle();
    expect(attempts).toBe(2);
  });

  it.each(['swept', 'already absent'])('returns capacity only after retained cleanup leases are %s', async mode => {
    const fixture = await setup();
    const body = { script: 'export function run() { return true; }', input: null };
    fixture.blockRemoval(true);
    expect((await fixture.execute(body)).status).toBe(503);
    expect((await fixture.execute(body)).status).toBe(503);
    expect((await fixture.execute(body)).status).toBe(429);
    const expiry = Math.max(...fixture.records.map(row => Number(row.config.Labels['roost.skill.expiresAt'])));

    // Unconfirmed deletion keeps both slots reserved, including failed sweeps.
    await fixture.broker.stopIdle(expiry + 1);
    expect(fixture.records.every(row => !row.removed)).toBe(true);
    expect((await fixture.execute(body)).status).toBe(429);
    fixture.blockRemoval(false);
    await fixture.broker.stopIdle(Math.min(...fixture.records.map(row => Number(row.config.Labels['roost.skill.expiresAt']))) - 1);
    expect(fixture.records.every(row => !row.removed)).toBe(true);
    expect((await fixture.execute(body)).status).toBe(429);

    // An externally removed container is absent from listContainers; an explicit
    // 404 check must reconcile that lease as well as successful sweep removals.
    if (mode === 'already absent') for (const row of fixture.records) row.removed = true;
    await fixture.broker.stopIdle(expiry + 1);
    expect(fixture.records.every(row => row.removed)).toBe(true);
    const recovered = await fixture.execute(body);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ ok: true, output: true });

    // Repeated reconciliation must not release a slot twice or raise the cap.
    await fixture.broker.stopIdle(expiry + 1);
    const block = { input: null, timeoutMs: 500, script: 'export async function run() { await new Promise(() => { setInterval(() => {}, 100); }); }' };
    const first = fixture.execute(block), second = fixture.execute(block);
    await vi.waitFor(() => expect(fixture.records.filter(row => !row.removed)).toHaveLength(2));
    expect((await fixture.execute(body)).status).toBe(429);
    await Promise.all([first, second]);
  });

  it.each([
    ['exception', 'export function run() { throw new Error("broken"); }'],
    ['missing export', 'export const value = 1;'],
    ['undefined result', 'export function run() {}'],
    ['nonfinite result', 'export function run() { return NaN; }'],
    ['spoofed success', 'process.stdout.write(JSON.stringify({ok:true,output:"forged"})); process.exit(1);'],
  ])('rejects %s based on process exit and output', async (_label, script) => {
    const fixture = await setup();
    const response = await fixture.execute({ script, input: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, output: null, error: expect.any(String) });
    expect(fixture.records[0].removed).toBe(true);
  });

  it.each(['stdout', 'stderr'])('fails closed when %s exceeds the shared output cap', async channel => {
    const fixture = await setup();
    const response = await fixture.execute({ script: `export function run() { process.${channel}.write('x'.repeat(300000)); return 1; }`, input: null });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ ok: false, output: null, error: expect.stringMatching(/output.*limit/i) });
    expect(JSON.stringify(result).length).toBeLessThan(300);
    expect(fixture.records[0].removed).toBe(true);
  });

  it('kills and removes an infinite loop using an external deadline', async () => {
    const fixture = await setup();
    const start = Date.now();
    const response = await fixture.execute({ script: 'export function run() { while (true) {} }', input: null, timeoutMs: 200 });
    expect(await response.json()).toEqual({ ok: false, output: null, error: 'Skill execution timed out' });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(fixture.records[0].removed).toBe(true);
  });

  it('caps concurrent executions and releases slots after forced cleanup', async () => {
    const fixture = await setup();
    const body = { script: 'export async function run() { await new Promise(() => { setInterval(() => {}, 100); }); }', input: null, timeoutMs: 500 };
    const first = fixture.execute(body), second = fixture.execute(body);
    while (fixture.records.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
    const third = await fixture.execute(body);
    expect(third.status).toBe(429);
    expect(fixture.records).toHaveLength(2);
    await Promise.all([first, second]);
    const next = await fixture.execute({ script: 'export function run() { return true; }', input: null });
    expect(await next.json()).toEqual({ ok: true, output: true });
    expect(fixture.records.every(row => row.removed)).toBe(true);
  });

  it('authenticates and validates before touching Docker while retaining health and lifecycle routes', async () => {
    const fixture = await setup();
    const body = { script: 'export function run(x) { return x; }', input: 1 };
    expect((await fixture.execute(body, false)).status).toBe(401);
    for (const invalid of [{ ...body, expected: 1 }, { script: body.script }, { ...body, timeoutMs: 0 }, { ...body, timeoutMs: 15001 }, { ...body, script: '' }]) {
      expect((await fixture.execute(invalid)).status).toBe(400);
    }
    expect(fixture.records).toHaveLength(0);
    const headers = { authorization: `Bearer ${token}` };
    expect(await (await fetch(fixture.base + '/health', { headers })).json()).toMatchObject({ available: true });
    expect(await (await fetch(fixture.base + '/lifecycle/stop-owner', { method: 'POST', headers, body: JSON.stringify({ ownerId: 'alice' }) })).json()).toEqual({ ok: true, stopped: 0 });
    expect((await fetch(fixture.base + '/execute', { method: 'POST', headers, body: '{}' })).status).toBe(400);
  });
});

describe.skipIf(!process.env.ROOST_SKILL_TEST_IMAGE)('real Docker skill isolation', () => {
  async function realFixture() {
    const docker = new Docker({ socketPath: process.env.ROOST_TEST_DOCKER_SOCKET || (process.platform === 'win32' ? '//./pipe/dockerDesktopLinuxEngine' : '/var/run/docker.sock') });
    const broker = createBroker({ docker, token, image: process.env.ROOST_SKILL_TEST_IMAGE });
    await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise(resolve => broker.server.close(() => resolve())));
    const base = `http://127.0.0.1:${(broker.server.address() as { port: number }).port}`;
    const before = new Set((await docker.listContainers({ all: true, filters: { label: ['roost-en.managed=skill-once-v1'] } })).map(row => row.Id));
    cleanup.push(async () => {
      const after = await docker.listContainers({ all: true, filters: { label: ['roost-en.managed=skill-once-v1'] } });
      expect(after.filter(row => !before.has(row.Id))).toEqual([]);
    });
    return async (body: unknown) => {
      const response = await fetch(base + '/skills/execute', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
      return response.json();
    };
  }

  it('runs Unicode JSON and enforces non-root, no network, read-only root, and no shared files or secrets', async () => {
    const execute = await realFixture();
    const input = { name: 'Live container 🐦', values: [false, null, 42] };
    const result = await execute({ input, script: `
      import fs from 'node:fs/promises';
      import os from 'node:os';
      export async function run(input) {
        let rootWritable = true;
        try { await fs.writeFile('/app/skill-write-probe', 'no'); } catch { rootWritable = false; }
        let priorFile = true;
        try { await fs.readFile('/tmp/skill-probe'); } catch { priorFile = false; }
        await fs.writeFile('/tmp/skill-probe', 'one-shot');
        let socket = true;
        try { await fs.stat('/var/run/docker.sock'); } catch { socket = false; }
        return { input, uid: process.getuid(), interfaces: Object.keys(os.networkInterfaces()), rootWritable,
          priorFile, socket, workspace: await fs.readdir('/workspace'),
          secrets: Object.keys(process.env).filter(key => /TOKEN|SECRET|PASSWORD|API_KEY|PROXY/i.test(key)) };
      }
    ` });
    expect(result).toEqual({ ok: true, output: { input, uid: 10001, interfaces: ['lo'], rootWritable: false, priorFile: false, socket: false, workspace: [], secrets: [] } });
    expect(await execute({ input: null, script: `import fs from 'node:fs/promises'; export async function run() { try { await fs.readFile('/tmp/skill-probe'); return true; } catch { return false; } }` })).toEqual({ ok: true, output: false });
  });

  it('uses host-observed exit status, output limits, and timeout and removes every container', async () => {
    const execute = await realFixture();
    expect(await execute({ input: null, script: 'process.stdout.write(JSON.stringify({ok:true})); process.exit(23);' })).toMatchObject({ ok: false, output: null });
    expect(await execute({ input: null, script: `export function run() { process.stderr.write('x'.repeat(300000)); return true; }` })).toEqual({ ok: false, output: null, error: 'Skill output limit exceeded' });
    expect(await execute({ input: null, script: 'export function run() { while (true) {} }', timeoutMs: 1000 })).toEqual({ ok: false, output: null, error: 'Skill execution timed out' });
  });

  it('restores real Docker capacity after transient finally-removal failures are swept', async () => {
    const docker = new Docker({ socketPath: process.env.ROOST_TEST_DOCKER_SOCKET || (process.platform === 'win32' ? '//./pipe/dockerDesktopLinuxEngine' : '/var/run/docker.sock') });
    const brokerDocker = Object.create(docker) as Docker;
    const created: Array<{ id: string; expiresAt: number }> = [];
    brokerDocker.createContainer = (async (config: Docker.ContainerCreateOptions) => {
      const container = await docker.createContainer(config);
      created.push({ id: container.id, expiresAt: Number(config.Labels!['roost.skill.expiresAt']) });
      if (created.length <= 2) container.remove = (async () => { throw Object.assign(new Error('Transient cleanup failure'), { statusCode: 503 }); }) as Docker.Container['remove'];
      return container;
    }) as Docker['createContainer'];
    const broker = createBroker({ docker: brokerDocker, token, image: process.env.ROOST_SKILL_TEST_IMAGE });
    await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise(resolve => broker.server.close(() => resolve())));
    cleanup.push(async () => {
      for (const container of created) {
        try { await docker.getContainer(container.id).remove({ force: true }); }
        catch (error) { if ((error as { statusCode?: number }).statusCode !== 404) throw error; }
      }
    });
    const execute = () => fetch(`http://127.0.0.1:${(broker.server.address() as { port: number }).port}/skills/execute`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ input: 'capacity restored 🐦', script: 'export function run(input) { return input; }' }),
    });
    expect((await execute()).status).toBe(503);
    expect((await execute()).status).toBe(503);
    expect((await execute()).status).toBe(429);
    await broker.stopIdle(Math.max(...created.map(container => container.expiresAt)) + 1);
    for (const container of created) await expect(docker.getContainer(container.id).inspect()).rejects.toMatchObject({ statusCode: 404 });
    const recovered = await execute();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ ok: true, output: 'capacity restored 🐦' });
  });

  it('exits autonomously after the client disconnects and broker cleanup is unavailable', async () => {
    const docker = new Docker({ socketPath: process.env.ROOST_TEST_DOCKER_SOCKET || (process.platform === 'win32' ? '//./pipe/dockerDesktopLinuxEngine' : '/var/run/docker.sock') });
    const brokerDocker = Object.create(docker) as Docker;
    let created: Docker.Container | undefined;
    let startedResolve!: () => void, cleanupAttemptedResolve!: () => void;
    const started = new Promise<void>(resolve => { startedResolve = resolve; });
    const cleanupAttempted = new Promise<void>(resolve => { cleanupAttemptedResolve = resolve; });
    brokerDocker.createContainer = (async (config: Docker.ContainerCreateOptions) => {
      const container = await docker.createContainer(config); created = container;
      const start = container.start.bind(container);
      container.start = (async (options: Docker.ContainerStartOptions) => { await start(options); startedResolve(); }) as Docker.Container['start'];
      // Simulate a lost broker: its finally block cannot remove or kill anything.
      container.remove = (async () => { cleanupAttemptedResolve(); }) as Docker.Container['remove'];
      return container;
    }) as Docker['createContainer'];
    const broker = createBroker({ docker: brokerDocker, token, image: process.env.ROOST_SKILL_TEST_IMAGE });
    await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise(resolve => broker.server.close(() => resolve())));
    cleanup.push(async () => { if (created) await docker.getContainer(created.id).remove({ force: true }); });
    const controller = new AbortController();
    const response = fetch(`http://127.0.0.1:${(broker.server.address() as { port: number }).port}/skills/execute`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: controller.signal,
      body: JSON.stringify({ input: null, timeoutMs: 1500, script: 'export function run() { while (true) {} }' }),
    }).catch(() => null);
    await started;
    controller.abort();
    await response;
    await cleanupAttempted;
    expect((await docker.getContainer(created!.id).inspect()).State.Running).toBe(true);
    const state = await docker.getContainer(created!.id).wait({ abortSignal: AbortSignal.timeout(6000) } as Docker.ContainerWaitOptions);
    expect(state.StatusCode).toBe(137);
    expect((await docker.getContainer(created!.id).inspect()).State.Running).toBe(false);
  });
});
