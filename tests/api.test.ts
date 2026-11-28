import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createStore } from "../lib/store";
import { stamp, type Agent, type Store, type Task } from "../lib/types";

const mocks = vi.hoisted(() => ({
  store: null as Store | null,
  sandbox: vi.fn(),
  createTask: vi.fn(),
  queueEvaluation: vi.fn(),
  resumeApproval: vi.fn(),
  getTaskDetail: vi.fn(),
}));
vi.mock("../lib/store", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/store")>("../lib/store");
  return { ...actual, getStore: async () => mocks.store! };
});
vi.mock("../lib/tasks", () => ({
  createTask: mocks.createTask,
  queueEvaluation: mocks.queueEvaluation,
  cancelTask: vi.fn(),
  retryTask: vi.fn(),
  reconcileTask: vi.fn(),
  getTaskDetail: mocks.getTaskDetail,
  resumeApproval: mocks.resumeApproval,
}));
vi.mock("../lib/health", () => ({
  getHealth: async () => ({
    model: false,
    database: "pglite-test",
    redis: false,
    workflow: false,
    sandbox: false,
  }),
}));
vi.mock("../lib/evaluation", () => ({
  getMetrics: async () => ({ completedTasks: 0, manualMinutesSaved: null }),
  runContractEvaluation: vi.fn(),
}));
vi.mock("../lib/model", () => ({
  embedText: async () => ({
    embedding: [1, 0, 0],
    embeddingModel: "test-embedding",
  }),
}));
vi.mock("../lib/sandbox", () => ({
  SANDBOX_TOOLS: [],
  executeSandboxTool: mocks.sandbox,
}));
vi.mock("../lib/mcp", () => ({
  validateMcpUrl: (url: string) => {
    const value = new URL(url);
    if (value.protocol !== "https:" || value.hostname === "127.0.0.1")
      throw new Error("Invalid MCP endpoint");
    return value;
  },
  listMcpTools: async () => [
    { name: "read_note", description: "Read", inputSchema: { type: "object" } },
  ],
  callMcpTool: vi.fn(),
}));

import { GET, POST, PATCH, DELETE } from "../app/api/[...path]/route";
const owner = "personal";
function request(
  method: string,
  path: string,
  input?: unknown,
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost:3100/api/" + path, {
    method,
    headers: {
      origin: "http://localhost:3100",
      ...(input === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
}
async function call(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  input?: unknown,
  headers: Record<string, string> = {},
) {
  return { GET, POST, PATCH, DELETE }[method](
    request(method, path, input, headers),
    { params: Promise.resolve({ path: path.split("?")[0].split("/") }) },
  );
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
beforeEach(() => {
  mocks.sandbox.mockReset();
  mocks.createTask.mockReset();
  mocks.queueEvaluation.mockReset();
});

describe("API authority and validation", () => {
  it("preserves real task/action identifiers while redacting actual model tokens", async () => {
    const id = "task-f95cc28edbb667d452e8c643022c1e51";
    await mocks.store!.put("task", stamp(owner, id));
    mocks.getTaskDetail.mockResolvedValue({ task: { id, ownerId: owner }, events: [{ id: id + "-action-1", taskId: id, summary: "token sk-fixturePrivate1234567890" }] });
    const response = await call("GET", `tasks/${id}`);
    expect(response.status).toBe(200);
    const value = await response.json();
    expect(value.task.id).toBe(id);
    expect(value.events[0].id).toBe(id + "-action-1");
    expect(value.events[0].taskId).toBe(id);
    expect(value.events[0].summary).not.toContain("sk-fixturePrivate1234567890");
  });
  it("requires authentication and rejects cross-site mutations", async () => {
    delete process.env.ROOST_DEV_NO_AUTH;
    expect((await call("GET", "bootstrap")).status).toBe(401);
    process.env.ROOST_DEV_NO_AUTH = "1";
    expect(
      (
        await call(
          "POST",
          "rooms",
          { name: "spoof", agentIds: [] },
          { origin: "https://attacker.invalid" },
        )
      ).status,
    ).toBe(403);
  });
  it("bootstraps real default members without invented usage metrics", async () => {
    const response = await call("GET", "bootstrap");
    expect(response.status).toBe(200);
    const value = await response.json();
    expect(value.agents.length).toBeGreaterThanOrEqual(3);
    expect(value.rooms[0].agentIds.length).toBeGreaterThanOrEqual(3);
    expect(value.metrics.completedTasks).toBe(0);
    expect(value.metrics.manualMinutesSaved).toBeNull();
    expect(JSON.stringify(value)).not.toContain("encryptedKey");
  });
  it("rejects forged owner and nonmember tools on agent creation", async () => {
    expect(
      (
        await call("POST", "agents", {
          ownerId: "victim",
          name: "bad",
          role: "test",
          instructions: "test",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("POST", "agents", {
          name: "bad-tool",
          role: "test",
          instructions: "test",
          tools: ["host.shell"],
        })
      ).status,
    ).toBe(400);
  });
  it("does not allow another owner’s agent to join a room", async () => {
    await mocks.store!.put("agent", {
      ...stamp("someone-else", "alien-agent"),
      name: "Another agent",
      slug: "alien",
      role: "test",
      instructions: "test",
      color: "sage",
      enabled: true,
      tools: [],
    } as Agent);
    expect(
      (
        await call("POST", "rooms", {
          name: "forbidden",
          agentIds: ["alien-agent"],
        })
      ).status,
    ).toBe(404);
  });
  it("passes the authenticated owner and original request ID into message creation", async () => {
    const rooms = await mocks.store!.list("room", owner);
    mocks.createTask.mockResolvedValue({
      task: { id: "created-task" },
      message: { id: "created-message" },
    });
    const response = await call("POST", `rooms/${rooms[0].id}/messages`, {
      content: "@Files Organise the material",
      requestId: "same-request",
    });
    expect(response.status).toBe(200);
    expect(mocks.createTask).toHaveBeenCalledWith(mocks.store, owner, {
      roomId: rooms[0].id,
      content: "@Files Organise the material",
      requestId: "same-request",
    });
  });
  it("encrypts MCP connection headers and returns only safe metadata", async () => {
    const created = await call("POST", "mcp", {
      name: "Notes",
      url: "https://example.invalid/mcp",
      enabled: true,
      headers: { Authorization: "Bearer private-fixture-secret" },
      allowedTools: [],
    });
    expect(created.status).toBe(200);
    const publicValue = await created.json();
    expect(publicValue.hasHeaders).toBe(true);
    expect(publicValue.headers).toBeUndefined();
    expect(publicValue.encryptedHeaders).toBeUndefined();
    const stored = await mocks.store!.get("mcp", publicValue.id, owner);
    expect(JSON.stringify(stored)).not.toContain("private-fixture-secret");
    const list = await (await call("GET", "mcp")).text();
    expect(list).not.toContain("private-fixture-secret");
    expect(list).not.toContain("encryptedHeaders");
  });
  it("requires a current Skill version before approving a model draft", async () => {
    const created = await (
      await call("POST", "memories", {
        kind: "procedural",
        name: "review-test",
        description: "Test skill",
        script: "print(1)",
        language: "python",
        approved: false,
      })
    ).json();
    expect(
      (
        await call("PATCH", `memories/${created.id}`, {
          approved: true,
          expectedUpdatedAt: "2000-01-01T00:00:00Z",
        })
      ).status,
    ).toBe(409);
    const approved = await call("PATCH", `memories/${created.id}`, {
      approved: true,
      expectedUpdatedAt: created.updatedAt,
    });
    expect(approved.status).toBe(200);
    expect((await approved.json()).skill.approved).toBe(true);
  });
  it("preserves omitted agent and MCP settings on partial updates", async () => {
    const agent = await (
      await call("POST", "agents", {
        name: "PatchTest",
        role: "test",
        instructions: "test",
        color: "violet",
        tools: ["file.read"],
      })
    ).json();
    const patchedAgent = await (
      await call("PATCH", `agents/${agent.id}`, { enabled: false })
    ).json();
    expect(patchedAgent.enabled).toBe(false);
    expect(patchedAgent.color).toBe("violet");
    expect(patchedAgent.tools).toEqual(["file.read"]);
    const connection = await (
      await call("POST", "mcp", {
        name: "Partial",
        url: "https://example.invalid/mcp",
        enabled: false,
        allowedTools: ["read_note"],
      })
    ).json();
    const patchedConnection = await (
      await call("PATCH", `mcp/${connection.id}`, { name: "Renamed" })
    ).json();
    expect(patchedConnection.enabled).toBe(false);
    expect(patchedConnection.allowedTools).toEqual(["read_note"]);
  });
  it("rejects invalid or past schedules and agents absent from the target room", async () => {
    const rooms = await mocks.store!.list("room", owner);
    const initial = {
      title: "reminder",
      description: "remind",
      dueAt: "2000-01-01T00:00:00Z",
      roomId: rooms[0].id,
      agentId: owner + "-calendar",
    };
    expect((await call("POST", "calendar", initial)).status).toBe(400);
    expect(
      (
        await call("POST", "calendar", {
          ...initial,
          dueAt: "2039-01-01T00:00:00Z",
          agentId: "alien-agent",
        })
      ).status,
    ).toBe(404);
  });
  it("checks file ownership before contacting the execution broker", async () => {
    const response = await call("GET", "files?agentId=alien-agent");
    expect(response.status).toBe(404);
    expect(mocks.sandbox).not.toHaveBeenCalled();
  });
  it("records an optional manual baseline only for an owned completed task", async () => {
    const task: Task = {
      ...stamp(owner, "feedback-test"),
      roomId: owner + "-welcome",
      requestId: "feedback-request",
      prompt: "Test",
      status: "completed",
      stack: [],
      turns: 1,
      maxTurns: 10,
      cancelRequested: false,
      evaluation: false,
    };
    await mocks.store!.put("task", task);
    expect(
      (
        await call("POST", "tasks/feedback-test", {
          action: "feedback",
          manualMinutes: 25,
        })
      ).status,
    ).toBe(200);
    expect(
      (await mocks.store!.get<Task>("task", task.id, owner))?.manualMinutes,
    ).toBe(25);
    expect(
      (
        await call("POST", "tasks/feedback-test", {
          action: "feedback",
          manualMinutes: -1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("POST", "tasks/feedback-test", {
          action: "feedback",
          manualMinutes: 10081,
        })
      ).status,
    ).toBe(400);
    await mocks.store!.put("task", { ...task, status: "running" });
    expect(
      (
        await call("POST", "tasks/feedback-test", {
          action: "feedback",
          manualMinutes: 5,
        })
      ).status,
    ).toBe(409);
  });
});
