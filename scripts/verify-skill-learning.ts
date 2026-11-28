import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Agent, Approval, Grant, Memory, Message, Room, Task, Trace } from "../lib/types";
import type { SkillLearning } from "../lib/skill-contract";

// Run against a real HTTP deployment. This script never supplies model replies,
// learning proposals, runtime implementations, or expected results to the service.
// node --env-file=.data/runtime.env --import tsx scripts/verify-skill-learning.ts
// Add --include-dedupe for a second, independent transformation category.
type LearningRecord = Pick<SkillLearning, "id" | "taskId" | "agentId" | "state" | "reason" | "checks" | "skillId" | "createdAt" | "updatedAt">;
type TaskDetail = { task: Task; events: Trace[] };
type Bootstrap = {
  agents: Agent[]; rooms: Room[]; tasks: Task[]; approvals: Approval[];
  settings: { model: string; baseUrl: string; embeddingModel?: string; hasApiKey: boolean };
  health: Record<string, unknown>;
};
type ObservedAction = {
  id: string; tool: string; agentId?: string; args: Record<string, unknown>;
  startedAt: string; finishedAt?: string;
  result?: { ok: boolean; uncertain: boolean; output: unknown };
};
type Check = { name: string; passed: boolean; detail: unknown; checkedAt: string };
type TaskEvidence = {
  stage: string; requestId: string; taskId?: string; input: unknown; expected: unknown;
  inputPath: string; outputPath: string; prompt: string; detail?: TaskDetail;
  actions: ObservedAction[]; messages?: Message[]; learning?: LearningRecord;
  approvals: { paused: TaskDetail; confirmation: TaskDetail; decision: Approval }[];
  files?: { path: string; sha256: string; bytes: number; parsed: unknown }[];
};
type CaseEvidence = {
  category: string; agentName: string; roomName: string; agent?: Agent; room?: Room;
  tasks: TaskEvidence[]; skill?: Memory;
  cleanup: { roomArchived?: boolean; agentDisabled?: boolean; cancelledTaskIds: string[]; revokedGrantIds: string[]; errors: string[] };
};
type Scenario = { key: string; instruction: string; inputs: unknown[]; expected: unknown[] };
const terminalTasks = new Set(["completed", "failed", "cancelled", "uncertain"]);
const terminalLearning = new Set(["published", "skipped", "rejected", "failed"]);
const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

function actionsFrom(events: Trace[]): ObservedAction[] {
  return events.filter((event) => event.type === "tool_start").map((event) => {
    const id = String(event.data.actionId);
    const result = events.find((item) => item.type === "tool_result" && item.data.actionId === id);
    return {
      id, tool: String(event.data.tool), agentId: event.agentId,
      args: event.data.args as Record<string, unknown>, startedAt: event.createdAt,
      finishedAt: result?.createdAt,
      result: result ? { ok: result.data.ok === true, uncertain: result.data.uncertain === true, output: result.data.output } : undefined,
    };
  });
}
function containsInput(value: unknown, expected: unknown): boolean {
  if (isDeepStrictEqual(value, expected)) return true;
  return !!value && typeof value === "object" && Object.values(value).some((item) => containsInput(item, expected));
}
function safeReport(value: unknown, password: string): unknown {
  if (typeof value === "string") return value
    .replaceAll(password, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9_.+/=-]+/gi, "Bearer [REDACTED]");
  if (Array.isArray(value)) return value.map((item) => safeReport(item, password));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, /^(password|cookie|authorization|apiKey|encryptedKey|encryptedHeaders|secret|token)$/i.test(key) ? "[REDACTED]" : safeReport(item, password),
  ]));
  return value;
}

export async function main(): Promise<void> {
  const flags = process.argv.slice(2);
  if (flags.some((flag) => flag !== "--include-dedupe")) throw new Error("Only --include-dedupe is supported");
  const password = process.env.ROOST_ACCESS_PASSWORD;
  if (!password) throw new Error("ROOST_ACCESS_PASSWORD must be supplied through the environment");
  const base = new URL(process.env.ROOST_BASE_URL || "http://127.0.0.1:3101");
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new Error("ROOST_BASE_URL must be an HTTP(S) application URL without credentials, query, or fragment");
  const baseUrl = base.href.replace(/\/$/, "");
  const timeoutMs = Number(process.env.ROOST_VERIFY_TIMEOUT_MS || 600_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 1_800_000)
    throw new Error("ROOST_VERIFY_TIMEOUT_MS must be between 30000 and 1800000");
  const runId = `skill-learning-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const directory = path.resolve(".data", "skill-learning-verification", runId);
  await mkdir(directory, { recursive: true });
  const report = {
    runId, startedAt: new Date().toISOString(), finishedAt: undefined as string | undefined,
    status: "running" as "running" | "passed" | "failed", baseUrl, model: undefined as Bootstrap["settings"] | undefined,
    environment: { node: process.version, platform: process.platform, health: {} as Record<string, unknown>, codeDigests: {} as Record<string, string> },
    evaluationMarking: {
      supportedByHttpApi: false,
      reason: "The HTTP message/task API does not support evaluation updates; evaluation=true suppresses automatic learning. Test task IDs are retained for an explicit post-run metrics exclusion.",
    },
    cases: [] as CaseEvidence[], checks: [] as Check[], error: undefined as string | undefined,
  };
  let sessionCookie = "";
  let interrupted = false;
  const onSignal = () => { interrupted = true; };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const progress = (event: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ event, runId, at: new Date().toISOString(), ...extra }));
  async function persist() {
    await writeFile(path.join(directory, "report.json"), JSON.stringify(safeReport(report, password!), null, 2) + "\n", { mode: 0o600 });
  }
  function check(name: string, passed: boolean, detail: unknown) {
    report.checks.push({ name, passed, detail, checkedAt: new Date().toISOString() });
    if (!passed) throw new Error(`Verification failed: ${name}`);
  }
  async function http(endpoint: string, method = "GET", body?: unknown): Promise<Response> {
    const response = await fetch(baseUrl + "/api/" + endpoint, {
      method,
      headers: {
        origin: base.origin,
        ...(sessionCookie ? { cookie: sessionCookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(45_000), redirect: "error", cache: "no-store",
    });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try { const value = await response.json(); if (typeof value?.error === "string") message += `: ${value.error}`; } catch {}
      throw new Error(String(safeReport(`${method} ${endpoint.split("?")[0]}: ${message}`, password!)));
    }
    return response;
  }
  async function api<T>(endpoint: string, method = "GET", body?: unknown): Promise<T> {
    return (await http(endpoint, method, body)).json() as Promise<T>;
  }
  async function capture(evidence: TaskEvidence): Promise<TaskDetail> {
    const detail = await api<TaskDetail>(`tasks/${encodeURIComponent(evidence.taskId!)}`);
    evidence.detail = detail;
    evidence.actions = actionsFrom(detail.events);
    return detail;
  }
  function assertAllowedActions(current: CaseEvidence, evidence: TaskEvidence, reuse: boolean) {
    const allowed = new Set(["file.list", "file.read", "file.write", "memory.search", ...(reuse ? ["skill.run"] : [])]);
    for (const action of evidence.actions) {
      if (!allowed.has(action.tool)) check(`${evidence.stage}: only permitted real tools execute`, false, action);
      if (action.agentId !== current.agent!.id) check(`${evidence.stage}: dedicated agent owns every action`, false, action);
      if (action.tool === "file.write" || action.tool === "file.read") {
        if (action.args.path !== evidence.inputPath && action.args.path !== evidence.outputPath)
          check(`${evidence.stage}: file access stays within this task's exact test paths`, false, action);
      }
      if (action.result && (!action.result.ok || action.result.uncertain)) check(`${evidence.stage}: every tool receipt is successful and certain`, false, action);
    }
  }
  async function waitForTask(current: CaseEvidence, evidence: TaskEvidence, reuse: boolean): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let previous = "";
    while (Date.now() < deadline) {
      if (interrupted) throw new Error("Verification interrupted; cleaning up only this run's work");
      const detail = await capture(evidence);
      checkIdentity(current, evidence, detail.task);
      assertAllowedActions(current, evidence, reuse);
      if (detail.task.status !== previous) {
        previous = detail.task.status;
        progress("task-state", { category: current.category, stage: evidence.stage, taskId: evidence.taskId, state: previous });
        await persist();
      }
      if (detail.task.status === "waiting_approval") {
        const action = detail.task.pendingAction;
        const acknowledged = evidence.approvals.find((item) => item.decision.id === detail.task.approvalId);
        if (acknowledged) {
          check(`${evidence.stage}: pending resume keeps the already approved action unchanged`, isDeepStrictEqual(action, acknowledged.decision.action), action);
          await wait(1_500);
          continue;
        }
        check(`${evidence.stage}: approval belongs to the intended learned Skill`,
          reuse && !!action && action.name === "skill.run" && action.agentId === current.agent!.id &&
          action.args.skillId === current.skill?.id && action.args.runtime === "isolated-json-v1" &&
          action.args.versionHash === current.skill?.skill?.learned?.versionHash,
          { taskId: detail.task.id, pendingAction: action });
        check(`${evidence.stage}: approval includes the unchanged new dataset`, containsInput(action!.args.input, evidence.input), action!.args.input);
        check(`${evidence.stage}: this task requests approval only once`, evidence.approvals.length === 0, { approvalId: detail.task.approvalId });
        const boot = await api<Bootstrap>("bootstrap");
        const approval = boot.approvals.find((item) => item.id === detail.task.approvalId);
        check(`${evidence.stage}: current pending approval is scoped to this exact test task`,
          !!approval && approval.status === "pending" && approval.taskId === evidence.taskId && approval.roomId === current.room!.id &&
          approval.ownerId === current.agent!.ownerId && approval.agentId === current.agent!.id && isDeepStrictEqual(approval.action, action), approval);
        check(`${evidence.stage}: no Skill ran before approval`, !evidence.actions.some((item) => item.tool === "skill.run"), evidence.actions);
        await wait(1_500);
        const confirmed = await capture(evidence);
        check(`${evidence.stage}: the real task remains paused until approval`,
          confirmed.task.status === "waiting_approval" && confirmed.task.approvalId === approval!.id &&
          isDeepStrictEqual(confirmed.task.pendingAction, action) && !evidence.actions.some((item) => item.tool === "skill.run"), confirmed);
        if (interrupted) throw new Error("Verification interrupted before approval");
        const decision = await api<Approval>(`approvals/${encodeURIComponent(approval!.id)}`, "POST", { decision: "approve", scope: "once" });
        evidence.approvals.push({ paused: detail, confirmation: confirmed, decision });
        check(`${evidence.stage}: server records exactly a one-time approval`, decision.status === "approved" && decision.scope === "once" && decision.taskId === evidence.taskId, decision);
        progress("approved-once", { taskId: evidence.taskId, approvalId: decision.id, skillId: current.skill!.id });
        await persist();
      } else if (terminalTasks.has(detail.task.status)) {
        check(`${evidence.stage}: real model task completed`, detail.task.status === "completed", { status: detail.task.status, error: detail.task.error, result: detail.task.result });
        evidence.messages = (await api<Message[]>(`rooms/${encodeURIComponent(current.room!.id)}/messages`)).filter((message) => message.taskId === evidence.taskId);
        if (reuse) {
          const calls = evidence.actions.filter((action) => action.tool === "skill.run");
          check(`${evidence.stage}: the model actually reused the same learned Skill once`, calls.length === 1 && calls[0].args.skillId === current.skill!.id && evidence.approvals.length === 1, calls);
          check(`${evidence.stage}: real Skill output equals the independent expected result`, calls[0].result?.ok === true && isDeepStrictEqual(calls[0].result.output, evidence.expected), { expected: evidence.expected, actual: calls[0].result?.output });
        }
        await persist();
        return;
      } else if (detail.task.status === "waiting_time") {
        check(`${evidence.stage}: task does not defer this immediate transformation`, false, detail.task);
      }
      await wait(1_500);
    }
    throw new Error(`Task timeout (${timeoutMs} ms): ${evidence.taskId}`);
  }
  function checkIdentity(current: CaseEvidence, evidence: TaskEvidence, task: Task) {
    if (task.id !== evidence.taskId || task.roomId !== current.room!.id || task.ownerId !== current.agent!.ownerId || task.requestId !== evidence.requestId)
      check(`${evidence.stage}: returned task identity matches the submitted request`, false, task);
  }
  async function verifyFiles(current: CaseEvidence, evidence: TaskEvidence) {
    evidence.files = [];
    for (const [filename, expected] of [[evidence.inputPath, evidence.input], [evidence.outputPath, evidence.expected]] as const) {
      const writes = evidence.actions.filter((action) => action.tool === "file.write" && action.args.path === filename && action.result?.ok === true);
      const reads = evidence.actions.filter((action) => action.tool === "file.read" && action.args.path === filename && action.result?.ok === true);
      check(`${evidence.stage}: model actually wrote and read ${path.posix.basename(filename)}`, writes.length >= 1 && reads.some((read) => read.startedAt >= writes.at(-1)!.startedAt), { writes, reads });
      const read = reads.at(-1)!;
      const output = read.result!.output as { content?: unknown; encoding?: string };
      const text = typeof output?.content === "string" ? output.encoding === "base64" ? Buffer.from(output.content, "base64").toString("utf8") : output.content : "";
      let readValue: unknown;
      try { readValue = JSON.parse(text); } catch { check(`${evidence.stage}: file.read returned JSON`, false, { filename, output }); }
      check(`${evidence.stage}: file.read data matches the independent expected content`, isDeepStrictEqual(readValue, expected), { filename, expected, actual: readValue });
      const response = await http("files/download?" + new URLSearchParams({ agentId: current.agent!.id, path: filename }));
      const bytes = new Uint8Array(await response.arrayBuffer());
      let actual: unknown;
      try { actual = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { check(`${evidence.stage}: downloaded artifact is valid JSON`, false, { filename, bytes: bytes.length }); }
      evidence.files.push({ path: filename, sha256: sha256(bytes), bytes: bytes.length, parsed: actual });
      await writeFile(path.join(directory, `${current.category}-${evidence.stage}-${path.posix.basename(filename)}`), bytes, { mode: 0o600 });
      check(`${evidence.stage}: downloaded file equals the independent expected content`, isDeepStrictEqual(actual, expected), { filename, expected, actual });
    }
    await persist();
  }
  async function waitForLearning(current: CaseEvidence, evidence: TaskEvidence, expectedState: "published" | "skipped") {
    const deadline = Date.now() + timeoutMs;
    let previous = "";
    while (Date.now() < deadline) {
      if (interrupted) throw new Error("Verification interrupted during learning");
      const records = await api<LearningRecord[]>("skill-learning");
      const job = records.find((record) => record.taskId === evidence.taskId && record.agentId === current.agent!.id);
      if (job) {
        evidence.learning = job;
        const state = `${job.state}:${job.checks.length}`;
        if (state !== previous) {
          previous = state;
          progress("learning-state", { taskId: evidence.taskId, learningId: job.id, state: job.state, checks: job.checks.length });
          await persist();
        }
        if (terminalLearning.has(job.state)) {
          check(`${evidence.stage}: automatic learning reaches ${expectedState}`, job.state === expectedState, job);
          if (expectedState === "published") {
            check(`${evidence.stage}: real example, independent and repeated checks all passed`,
              job.checks.length >= 5 && job.checks.every((item) => item.passed && item.actualHash === item.expectedHash) &&
              job.checks.filter((item) => item.kind === "example").length >= 2 && job.checks.filter((item) => item.kind === "heldout").length >= 2 &&
              job.checks.some((item) => item.kind === "repeat"), job.checks);
            const memories = await api<Memory[]>("memories?kind=procedural");
            current.skill = memories.find((memory) => memory.id === job.skillId);
            const skill = current.skill?.skill;
            check(`${evidence.stage}: the published Skill retains the correct proof and source task`,
              !!current.skill && current.skill.agentId === current.agent!.id && skill?.approved === true && skill.runtime === "isolated-json-v1" &&
              skill.learned?.jobId === job.id && skill.learned.sourceTaskIds.includes(evidence.taskId!) && skill.learned.testCount === job.checks.length &&
              !!skill.parameters?.length && !!skill.inputDescription && !!skill.outputDescription, current.skill);
          } else {
            check(`${evidence.stage}: successful reuse did not publish a duplicate Skill`, !job.skillId && job.checks.length === 0, job);
            const memories = (await api<Memory[]>("memories?kind=procedural")).filter((memory) => memory.agentId === current.agent!.id && memory.skill?.learned);
            check(`${evidence.stage}: exactly the original learned Skill remains for this dedicated agent`, memories.length === 1 && memories[0].id === current.skill!.id, memories.map((memory) => ({ id: memory.id, learned: memory.skill?.learned })));
          }
          await persist();
          return;
        }
      }
      await wait(2_000);
    }
    throw new Error(`Learning timeout (${timeoutMs} ms): ${evidence.taskId}`);
  }
  async function runScenario(scenario: Scenario, index: number) {
    const suffix = runId.slice(-8) + index;
    const current: CaseEvidence = {
      category: scenario.key, agentName: `SkillCheck${suffix}`, roomName: `Skill learning check ${suffix} ${scenario.key}`,
      tasks: [], cleanup: { cancelledTaskIds: [], revokedGrantIds: [], errors: [] },
    };
    report.cases.push(current);
    await persist();
    current.agent = await api<Agent>("agents", "POST", {
      name: current.agentName, role: "Independent data transformation verifier",
      instructions: "Process the data transformations and JSON files requested in this room. Follow the specified input and output contract. Read back every file after writing it. To reuse a skill, call skill.run with the new input. Do not use a shell or the network, access unrelated files, or manually save a skill.",
      tools: ["file.list", "file.read", "file.write", "memory.search", "skill.run"],
    });
    current.room = await api<Room>("rooms", "POST", { name: current.roomName, agentIds: [current.agent.id] });
    await persist();
    for (let stage = 0; stage < scenario.inputs.length; stage++) {
      const reuse = stage > 0;
      const stageName = stage === 0 ? "source" : stage === 1 ? "reuse" : "repeat-reuse";
      const prefix = `verification/${runId}/${scenario.key}/${stageName}`;
      const inputPath = `${prefix}/input.json`, outputPath = `${prefix}/output.json`;
      const prompt = `@${current.agent.name} ${reuse ? "Reuse the skill you just learned to transform the new data below. Select the appropriate skill and map the data to its declared inputs. You must call skill.run; do not reimplement the algorithm or calculate the result yourself." : "Perform this repeatable data transformation. This is the first time you are working out the method. Use file reads and writes only, without calling an existing skill or saving a skill manually."}\n` +
        `Transformation rules: ${scenario.instruction}\nInput data: ${JSON.stringify(scenario.inputs[stage])}\n` +
        `First save the original input JSON exactly as given to ${inputPath} and read it back with file.read. Then ${reuse ? "Run the selected skill and use its actual output" : "Transform the data according to the rules and use the result"} and save it as plain JSON to ${outputPath}. Use file.read to verify the output file. Include no Markdown, commentary or additional object wrapper in that file. Report both paths and the verification result.\n` +
        "Only access these two test files. Do not use a shell, the network, unrelated files or memory.save. Wait for approval if the skill requests it.";
      const evidence: TaskEvidence = {
        stage: stageName, requestId: `${runId}-${scenario.key}-${stageName}`, input: scenario.inputs[stage], expected: scenario.expected[stage],
        inputPath, outputPath, prompt, actions: [], approvals: [],
      };
      current.tasks.push(evidence);
      await persist();
      const created = await api<{ task: Task }>(`rooms/${encodeURIComponent(current.room.id)}/messages`, "POST", { content: prompt, requestId: evidence.requestId });
      evidence.taskId = created.task.id;
      evidence.detail = { task: created.task, events: [] };
      check(`${stageName}: the new task is eligible for normal automatic learning`, created.task.evaluation === false && created.task.learnSkills === true, { taskId: created.task.id, evaluation: created.task.evaluation, learnSkills: created.task.learnSkills });
      progress("task-created", { category: current.category, stage: stageName, taskId: evidence.taskId });
      await persist();
      await waitForTask(current, evidence, reuse);
      await verifyFiles(current, evidence);
      await waitForLearning(current, evidence, reuse ? "skipped" : "published");
    }
  }
  async function cleanup() {
    for (const current of report.cases) {
      const attempt = async (label: string, action: () => Promise<void>) => {
        try { await action(); } catch (error) { current.cleanup.errors.push(`${label}: ${String(safeReport(error instanceof Error ? error.message : String(error), password!))}`); }
      };
      // Recover resource identities after an ambiguous HTTP response, matching
      // only this run's unique names or request IDs, never broad user resources.
      await attempt("recover test identities", async () => {
        const boot = await api<Bootstrap>("bootstrap");
        current.agent ??= boot.agents.find((agent) => agent.name === current.agentName);
        current.room ??= boot.rooms.find((room) => room.name === current.roomName && room.agentIds.includes(current.agent?.id || ""));
        for (const evidence of current.tasks) evidence.taskId ??= boot.tasks.find((task) => task.requestId === evidence.requestId && task.roomId === current.room?.id)?.id;
      });
      for (const evidence of current.tasks.filter((item) => item.taskId)) {
        await attempt(`cancel ${evidence.taskId} if still active`, async () => {
          const detail = await capture(evidence);
          checkIdentity(current, evidence, detail.task);
          if (!terminalTasks.has(detail.task.status)) {
            await api(`tasks/${encodeURIComponent(evidence.taskId!)}`, "POST", { action: "cancel" });
            current.cleanup.cancelledTaskIds.push(evidence.taskId!);
            await capture(evidence);
          }
        });
      }
      if (current.agent) await attempt("revoke only this test agent's one-time grants", async () => {
        const grants = await api<Grant[]>("grants");
        const actionIds = new Set(current.tasks.flatMap((task) => [
          ...task.approvals.map((approval) => approval.decision.action.id),
          ...task.actions.filter((action) => action.tool === "skill.run").map((action) => action.id),
          ...(task.detail?.task.pendingAction?.name === "skill.run" ? [task.detail.task.pendingAction.id] : []),
        ]));
        for (const grant of grants.filter((item) => item.agentId === current.agent!.id && item.scope === "once" && !!item.actionId && actionIds.has(item.actionId) && !item.revoked)) {
          await api(`grants/${encodeURIComponent(grant.id)}`, "DELETE");
          current.cleanup.revokedGrantIds.push(grant.id);
        }
      });
      if (current.room) await attempt("archive test room", async () => {
        const room = await api<Room>(`rooms/${encodeURIComponent(current.room!.id)}`, "PATCH", { archived: true });
        if (!room.archived) throw new Error("Room was not archived");
        current.cleanup.roomArchived = true;
      });
      if (current.agent) await attempt("disable test agent", async () => {
        const agent = await api<Agent>(`agents/${encodeURIComponent(current.agent!.id)}`, "PATCH", { enabled: false });
        if (agent.enabled) throw new Error("Agent remains enabled");
        current.cleanup.agentDisabled = true;
      });
      report.checks.push({ name: `${current.category}: created resources are inactive and retained for audit`, passed: current.cleanup.errors.length === 0 && (!current.room || current.cleanup.roomArchived === true) && (!current.agent || current.cleanup.agentDisabled === true), detail: current.cleanup, checkedAt: new Date().toISOString() });
    }
    if (sessionCookie) {
      try { await api("auth", "DELETE"); } catch (error) {
        report.checks.push({ name: "revoke this verification login session", passed: false, detail: String(safeReport(error instanceof Error ? error.message : String(error), password!)), checkedAt: new Date().toISOString() });
      }
    }
  }
  try {
    for (const filename of ["lib/model.ts", "lib/engine.ts", "lib/skill-learning.ts", "lib/skill-learning-model.ts", "lib/skill-execution.ts", "lib/tools.ts", "scripts/verify-skill-learning.ts"])
      report.environment.codeDigests[filename] = sha256(await readFile(filename));
    const login = await http("auth", "POST", { password });
    sessionCookie = login.headers.get("set-cookie")?.split(";")[0] || "";
    check("real service issues an authenticated session", sessionCookie.startsWith("roost_en_session="), { authenticated: !!sessionCookie });
    const boot = await api<Bootstrap>("bootstrap");
    report.model = boot.settings;
    report.environment.health = boot.health;
    check("real model and execution services are configured", boot.settings.hasApiKey && boot.health.model === true && boot.health.sandbox === true, { settings: boot.settings, health: boot.health });
    await persist();
    const aggregate: Scenario = {
      key: "category-total", instruction: "The input is an array of objects with a string category and integer amount. Sum amounts by category. Return objects containing exactly category and integer total, ordered by category in ascending ASCII order. Include negative values. Return an empty array for empty input.",
      inputs: [
        [{ category: "pear", amount: 7 }, { category: "apple", amount: 4 }, { category: "pear", amount: 5 }],
        [{ category: "citrus", amount: 9 }, { category: "apple", amount: -2 }, { category: "citrus", amount: 6 }, { category: "berry", amount: 4 }],
        [{ category: "berry", amount: 6 }, { category: "almond", amount: 1 }, { category: "berry", amount: -2 }],
      ],
      expected: [
        [{ category: "apple", total: 4 }, { category: "pear", total: 12 }],
        [{ category: "apple", total: -2 }, { category: "berry", total: 4 }, { category: "citrus", total: 15 }],
        [{ category: "almond", total: 1 }, { category: "berry", total: 4 }],
      ],
    };
    await runScenario(aggregate, 0);
    if (flags.includes("--include-dedupe")) await runScenario({
      key: "unique-sort", instruction: "The input is an array of lowercase ASCII strings. Remove exact duplicates and return the strings in ascending ASCII order. Preserve all characters and their case. Return an empty array for empty input.",
      inputs: [["pear", "apple", "pear"], ["zebra", "apple", "zebra", "berry", "apple"], ["kiwi", "kiwi", "apricot", "cherry"]],
      expected: [["apple", "pear"], ["apple", "berry", "zebra"], ["apricot", "cherry", "kiwi"]],
    }, 1);
  } catch (error) {
    report.error = String(safeReport(error instanceof Error ? error.message : String(error), password));
    report.checks.push({ name: "complete real HTTP learning and reuse verification", passed: false, detail: report.error, checkedAt: new Date().toISOString() });
  } finally {
    await cleanup();
    report.finishedAt = new Date().toISOString();
    report.status = report.error || report.checks.some((item) => !item.passed) ? "failed" : "passed";
    await persist();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    console.log(JSON.stringify({ runId, status: report.status, checks: report.checks.length, passed: report.checks.filter((item) => item.passed).length, file: path.join(directory, "report.json"), taskIds: report.cases.flatMap((item) => item.tasks.map((task) => task.taskId).filter(Boolean)), agentIds: report.cases.map((item) => item.agent?.id).filter(Boolean), error: report.error }));
    if (report.status !== "passed") process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : "Verification could not start"); process.exitCode = 1; });
}
