import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createStore } from "../lib/store";
import { skillVersionHash, type SkillLearning } from "../lib/skill-contract";
import { stamp, type Memory, type Store } from "../lib/types";

const mocks = vi.hoisted(() => ({ store: null as Store | null }));
vi.mock("../lib/store", async () => ({
  ...await vi.importActual<typeof import("../lib/store")>("../lib/store"),
  getStore: async () => mocks.store!,
}));
vi.mock("../lib/tasks", () => ({
  createTask: vi.fn(), cancelTask: vi.fn(), retryTask: vi.fn(),
  reconcileTask: vi.fn(), getTaskDetail: vi.fn(), queueEvaluation: vi.fn(),
  resumeApproval: vi.fn(),
}));

import { GET, POST, PATCH } from "../app/api/[...path]/route";
const owner = "personal";
async function call(method: "GET" | "POST" | "PATCH", path: string, input?: unknown) {
  return { GET, POST, PATCH }[method](new Request(`http://localhost:3100/api/${path}`, {
    method,
    headers: { origin: "http://localhost:3100", "content-type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
  }), { params: Promise.resolve({ path: path.split("?")[0].split("/") }) });
}
async function learnedMemory(id: string, ownerId = owner): Promise<Memory> {
  const memory: Memory = {
    ...stamp(ownerId, `learned-skill-${id}`), kind: "procedural", content: "Sum the input numbers",
    sourceIds: [`task-${id}`], importance: 0.8, accessCount: 0, archived: false, day: "2026-11-19",
    skill: {
      name: id, description: "Sum the input numbers", language: "javascript",
      script: "return { total: input.values.reduce((sum, value) => sum + value, 0) };", approved: true,
    },
  };
  const contract = {
    script: memory.skill!.script,
    parameters: [{ name: "values", type: "array" as const, description: "Numbers to add", required: true }],
    inputDescription: "A set of numbers", outputDescription: "Sum of the numbers",
  };
  return mocks.store!.put<Memory>("memory", {
    ...memory,
    skill: {
      ...memory.skill!, ...contract, runtime: "isolated-json-v1",
      exampleInput: { values: [1, 2] },
      learned: {
        jobId: `learning-${id}`, sourceTaskIds: [`task-${id}`],
        versionHash: skillVersionHash(contract), validatedAt: memory.updatedAt, testCount: 3,
      },
    },
  });
}

beforeAll(async () => {
  vi.stubEnv("ROOST_PUBLIC_URL", "http://localhost:3100");
  process.env.ROOST_DEV_NO_AUTH = "1";
  process.env.ROOST_SECRET_KEY = "ab".repeat(32);
  mocks.store = await createStore({ dataDir: "memory://" });
});
afterAll(async () => {
  await mocks.store?.close();
  vi.unstubAllEnvs();
  delete process.env.ROOST_DEV_NO_AUTH;
  delete process.env.ROOST_SECRET_KEY;
});

describe("automatic Skill learning API", () => {
  it("requires a signed-in owner to read learning records", async () => {
    delete process.env.ROOST_DEV_NO_AUTH;
    try {
      expect((await call("GET", "skill-learning")).status).toBe(401);
    } finally {
      process.env.ROOST_DEV_NO_AUTH = "1";
    }
  });

  it("returns only the current owner's learning progress and real checks without raw source or code", async () => {
    const learning: SkillLearning = {
      ...stamp(owner, "learning-visible"), taskId: "source-task", agentId: "agent-one",
      state: "rejected", reason: "An edge case returned a different result",
      source: { taskId: "source-task", agentId: "agent-one", prompt: "Summarise this month's figures", result: "PRIVATE_RESULT", actions: [] },
      checks: [{ name: "Empty list", kind: "heldout", passed: false, inputHash: "a", expectedHash: "b", actualHash: "c", checkedAt: "2026-11-19T12:00:00Z" }],
    };
    await mocks.store!.put("skill_learning", learning);
    await mocks.store!.put("skill_learning", { ...learning, ...stamp("someone-else", "learning-private"), reason: "PRIVATE_OWNER" });
    const response = await call("GET", "skill-learning?ownerId=someone-else");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const rows = await response.json();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: learning.id, taskId: "source-task", state: "rejected", reason: learning.reason, checks: learning.checks });
    expect(rows[0].sourceTaskTitle).toBe("Summarise this month's figures");
    expect(rows[0].source).toBeUndefined();
    expect(rows[0].proposal).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_");
  });

  it("keeps another owner's learned Skill outside approval access", async () => {
    const memory = await learnedMemory("private-skill", "someone-else");
    expect((await call("PATCH", `memories/${memory.id}`, {
      approved: true, expectedUpdatedAt: memory.updatedAt,
    })).status).toBe(404);
  });

  it.each(["script", "parameters", "inputDescription", "outputDescription", "language", "runtime"] as const)(
    "does not let approval bypass a learned Skill's changed %s", async (field) => {
      const memory = await learnedMemory(`tampered-${field}`);
      const changed = { ...memory.skill!, approved: false };
      if (field === "parameters") changed.parameters = [];
      else if (field === "language") changed.language = "shell";
      else if (field === "runtime") delete changed.runtime;
      else changed[field] = "changed after validation";
      await mocks.store!.put("memory", { ...memory, skill: changed });
      const response = await call("PATCH", `memories/${memory.id}`, {
        approved: true, expectedUpdatedAt: memory.updatedAt,
      });
      expect(response.status).toBe(409);
      expect((await mocks.store!.get<Memory>("memory", memory.id, owner))?.skill?.approved).toBe(false);
    },
  );

  it("allows pausing and restoring a validated version without creating execution grants", async () => {
    const memory = await learnedMemory("pause-and-restore");
    const pausedResponse = await call("PATCH", `memories/${memory.id}`, { approved: false, expectedUpdatedAt: memory.updatedAt });
    expect(pausedResponse.status).toBe(200);
    const paused = await pausedResponse.json();
    expect(paused.skill.learned).toEqual(memory.skill!.learned);
    const response = await call("PATCH", `memories/${memory.id}`, { approved: true, expectedUpdatedAt: paused.updatedAt });
    expect(response.status).toBe(200);
    expect((await response.json()).skill.approved).toBe(true);
    expect(await mocks.store!.list("grant", owner)).toEqual([]);
  });

  it("invalidates automatic validation when a contract is edited", async () => {
    const memory = await learnedMemory("edit-contract");
    const response = await call("PATCH", `memories/${memory.id}`, {
      inputDescription: "Non-negative numbers", expectedUpdatedAt: memory.updatedAt,
    });
    expect(response.status).toBe(200);
    const edited = await response.json();
    expect(edited.skill.approved).toBe(false);
    expect(edited.skill.inputDescription).toBe("Non-negative numbers");
    expect((await call("PATCH", `memories/${memory.id}`, { approved: true, expectedUpdatedAt: edited.updatedAt })).status).toBe(409);
  });

  it("cannot edit and approve an automatically learned version in the same request", async () => {
    const memory = await learnedMemory("edit-and-approve");
    const response = await call("PATCH", `memories/${memory.id}`, {
      script: "return { total: 0 };", approved: true, expectedUpdatedAt: memory.updatedAt,
    });
    expect(response.status).toBe(409);
    expect((await mocks.store!.get<Memory>("memory", memory.id, owner))?.skill?.script).toBe(memory.skill!.script);
  });

  it("rejects automatic validation metadata injected through the manual form", async () => {
    const memory = await learnedMemory("forged-learned");
    const response = await call("POST", "memories", {
      kind: "procedural", name: memory.skill!.name, description: memory.skill!.description,
      script: "return { total: 999 };", language: "javascript", approved: true,
      runtime: "isolated-json-v1", learned: memory.skill!.learned,
    });
    expect(response.status).toBe(400);
  });
});
