import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { readUtf8 } from './protocol.mjs';

export const MAX_SKILL_REQUEST_BYTES = 512 * 1024;
const MAX_SCRIPT_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;
// The broker's requested deadline remains unchanged. The independent process
// watchdog gets one extra second for Node startup and runs even if the broker dies.
const PROCESS_STARTUP_GRACE_MS = 1000;

export function validateSkillRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['script', 'input', 'timeoutMs'].includes(key))
      || typeof value.script !== 'string' || !value.script.trim()
      || Buffer.byteLength(value.script) > MAX_SCRIPT_BYTES
      || !Object.hasOwn(value, 'input')
      || (value.timeoutMs !== undefined && (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 100 || value.timeoutMs > 15000))) {
    throw new Error('Invalid skill execution request');
  }
  const encoded = encodeJson(value.input);
  if (Buffer.byteLength(encoded) + Buffer.byteLength(value.script) > MAX_SKILL_REQUEST_BYTES) throw new Error('Skill input too large');
  return { script: value.script, input: value.input, timeoutMs: value.timeoutMs ?? DEFAULT_TIMEOUT_MS };
}

function encodeJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (item === undefined || ['function', 'symbol', 'bigint'].includes(typeof item)
        || (typeof item === 'number' && !Number.isFinite(item))) throw new Error('Skill must return JSON');
    return item;
  });
}

function containerConfig(image, scope, timeoutMs) {
  const hardTimeoutMs = timeoutMs + PROCESS_STARTUP_GRACE_MS;
  return {
    name: `roost-en-skill-${randomUUID()}`, Image: image, User: '10001:10001', WorkingDir: '/tmp',
    Entrypoint: [], Cmd: ['/usr/bin/timeout', '--signal=KILL', `${hardTimeoutMs / 1000}s`, 'node', '--max-old-space-size=96', '/app/skill-runner.mjs', '--worker'],
    AttachStdin: true, AttachStdout: true, AttachStderr: true, OpenStdin: true, StdinOnce: true, Tty: false,
    NetworkDisabled: true,
    Env: ['NODE_ENV=production', 'HOME=/tmp', 'TMPDIR=/tmp', 'ROOST_WORKSPACE='],
    Labels: { 'roost-en.managed': 'skill-once-v1', 'roost.skill.scope': scope, 'roost.skill.expiresAt': String(Date.now() + hardTimeoutMs) },
    HostConfig: {
      NetworkMode: 'none', Mounts: [], Privileged: false, ReadonlyRootfs: true,
      CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'],
      Memory: 134217728, MemorySwap: 134217728, NanoCpus: 500000000, PidsLimit: 32,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m,uid=10001,gid=10001,mode=700' },
      ShmSize: 8388608, RestartPolicy: { Name: 'no' }, LogConfig: { Type: 'none' },
    },
  };
}

class ExecutionFailure extends Error {}

function attachSkillStream(docker, container, stdin, signal) {
  // Dockerode's attach helper also serializes its query options as a POST body.
  // An early HTTP upgrade can forward those bytes into container stdin. An
  // explicit zero-byte body preserves the single JSON payload protocol.
  return new Promise((resolve, reject) => docker.modem.dial({
    path: `/containers/${container.id}/attach?`, method: 'POST',
    options: { _query: { stream: true, stdin, stdout: !stdin, stderr: !stdin } },
    file: Buffer.alloc(0), headers: { 'Content-Type': 'application/octet-stream' },
    isStream: true, hijack: true, openStdin: false, abortSignal: signal,
    statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
  }, (error, stream) => error ? reject(error) : resolve(stream)));
}

// The deployment scope is derived from the broker token, never the token itself.
// Recheck Docker's inspected labels so a stale enumeration cannot widen cleanup.
export async function sweepExpiredSkills({ docker, scope }, now = Date.now()) {
  const expired = labels => labels?.['roost-en.managed'] === 'skill-once-v1'
    && labels['roost.skill.scope'] === scope
    && /^\d+$/.test(labels['roost.skill.expiresAt'] ?? '')
    && Number.isSafeInteger(Number(labels['roost.skill.expiresAt']))
    && Number(labels['roost.skill.expiresAt']) > 0
    && Number(labels['roost.skill.expiresAt']) <= now;
  const rows = await docker.listContainers({ all: true, filters: { label: ['roost-en.managed=skill-once-v1', 'roost.skill.scope=' + scope] }, abortSignal: AbortSignal.timeout(3000) });
  let removed = 0;
  for (const row of rows) {
    if (!expired(row.Labels)) continue;
    try {
      const container = docker.getContainer(row.Id);
      const info = await container.inspect({ abortSignal: AbortSignal.timeout(3000) });
      if (!expired(info.Config?.Labels)) continue;
      await container.remove({ force: true, abortSignal: AbortSignal.timeout(3000) });
      removed++;
    } catch { /* A vanished container is harmless; transient failures retry next sweep. */ }
  }
  return { removed };
}

// This code runs in the broker. Never import or evaluate candidate source here.
export function createSkillExecutor({ docker, image, scope, maxConcurrent = 2 }) {
  if (!/^[a-f0-9]{64}$/.test(scope ?? '')) throw new Error('Skill execution scope is required');
  // Each reservation follows its own container until deletion is confirmed.
  // A counter alone cannot recover slots retained after a transient remove error.
  const leases = new Map();
  async function executeSkill(request) {
    const action = validateSkillRequest(request);
    if (leases.size >= maxConcurrent) {
      const error = new Error('Skill execution capacity reached'); error.statusCode = 429; throw error;
    }
    const config = containerConfig(image, scope, action.timeoutMs);
    const lease = { id: config.name, expiresAt: Number(config.Labels['roost.skill.expiresAt']), cleanupPending: false };
    leases.set(config.name, lease);
    const controller = new AbortController();
    let container, stream, inputStream, timer, outputBytes = 0;
    const chunks = [];
    async function remove(target) {
      try { await target.remove({ force: true, abortSignal: AbortSignal.timeout(3000) }); }
      catch (error) { if (error.statusCode !== 404) throw new Error('Cannot clean up skill container'); }
    }
    async function checkDeadline() {
      // A delayed Docker response may arrive after the deadline and first removal.
      // Remove that late container as well, and never start it.
      if (controller.signal.aborted) {
        if (container) await remove(container);
        throw new ExecutionFailure('Skill execution timed out');
      }
    }
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new ExecutionFailure('Skill execution timed out'));
        controller.abort();
      }, action.timeoutMs);
    });
    const execution = (async () => {
      container = await docker.createContainer({ ...config, abortSignal: controller.signal });
      lease.id = container.id || config.name;
      await checkDeadline();
      // Keep stdin separate: half-closing a Docker named-pipe connection can also
      // close its readable side before the process writes its result.
      stream = await attachSkillStream(docker, container, false, controller.signal);
      await checkDeadline();
      const ended = new Promise((resolve, reject) => {
        stream.once('end', resolve);
        stream.once('close', resolve);
        stream.once('error', reject);
      });
      // Attach a handler immediately; start() can reject before we await ended.
      ended.catch(() => undefined);
      inputStream = await attachSkillStream(docker, container, true, controller.signal);
      inputStream.on('error', error => stream.destroy(error));
      await checkDeadline();
      const destination = capture => new Writable({ write(chunk, _encoding, done) {
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          stream.destroy(new ExecutionFailure('Skill output limit exceeded'));
        } else if (capture) chunks.push(Buffer.from(chunk));
        done();
      } });
      docker.modem.demuxStream(stream, destination(true), destination(false));
      await container.start({ abortSignal: controller.signal });
      await checkDeadline();
      inputStream.end(JSON.stringify({ script: action.script, input: action.input }));
      const [state] = await Promise.all([container.wait({ abortSignal: controller.signal }), ended]);
      if (outputBytes > MAX_OUTPUT_BYTES) throw new ExecutionFailure('Skill output limit exceeded');
      if (state.StatusCode !== 0 || state.Error) throw new ExecutionFailure('Skill exited without a valid result');
      let output;
      try {
        output = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        encodeJson(output);
      } catch { throw new ExecutionFailure('Skill returned invalid JSON'); }
      // Only the host decides execution success. Script-returned flags are data.
      return { ok: true, output };
    })();
    try { return await Promise.race([execution, deadline]); }
    catch (error) {
      if (error instanceof ExecutionFailure) return { ok: false, output: null, error: error.message };
      const unavailable = new Error('Skill execution environment is unavailable'); unavailable.statusCode = 503; throw unavailable;
    } finally {
      clearTimeout(timer);
      controller.abort();
      stream?.destroy();
      inputStream?.destroy();
      // Retain the slot if cleanup fails, so an unhealthy daemon cannot accumulate
      // an unbounded number of still-running containers through repeated requests.
      lease.cleanupPending = true;
      await remove(container || docker.getContainer(config.name));
      leases.delete(config.name);
    }
  }
  executeSkill.sweepExpired = async (now = Date.now()) => {
    const result = await sweepExpiredSkills({ docker, scope }, now);
    for (const [name, lease] of leases) {
      if (!lease.cleanupPending || lease.expiresAt > now) continue;
      try {
        // Probe by container ID as it may already have vanished from enumeration.
        // Merely expiring, failing removal, or changing ownership never frees a slot.
        await docker.getContainer(lease.id).inspect({ abortSignal: AbortSignal.timeout(3000) });
      } catch (error) {
        if (error.statusCode === 404 && leases.get(name) === lease) leases.delete(name);
      }
    }
    return result;
  };
  return executeSkill;
}

// Only this entry point runs inside the disposable, unprivileged container.
async function worker() {
  try {
    const { script, input } = JSON.parse(await readUtf8(process.stdin, MAX_SKILL_REQUEST_BYTES));
    const module = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
    if (typeof module.run !== 'function') throw new Error('Skill must export run');
    const result = encodeJson(await module.run(input));
    if (Buffer.byteLength(result) > MAX_OUTPUT_BYTES) throw new Error('Skill output limit exceeded');
    process.stdout.write(result);
  } catch {
    process.stderr.write('Skill execution failed\n');
    process.exitCode = 1;
  }
}
if (process.argv[2] === '--worker' && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await worker();
