import { randomUUID } from "node:crypto";
import { z } from "zod";
import * as auth from "../../../lib/auth";
import {
  api,
  body,
  checkOrigin,
  COOKIE,
  equalSecret,
  HttpError,
  issueSession,
} from "../../../lib/auth";
import {
  encrypt,
  OWNER,
  publicSettings,
  updateSettings,
} from "../../../lib/config";
import { getStore } from "../../../lib/store";
import { DEFAULT_TOOLS, seedWorkspace } from "../../../lib/seed";
import {
  consolidateMemories,
  saveSemantic,
  saveSkill,
  searchMemories,
} from "../../../lib/memory";
import { embedText } from "../../../lib/model";
import { getMetrics } from "../../../lib/evaluation";
import { getHealth } from "../../../lib/health";
import {
  createTask,
  cancelTask,
  retryTask,
  reconcileTask,
  getTaskDetail,
  queueEvaluation,
  resumeApproval,
} from "../../../lib/tasks";
import { decideApproval, digest, revokeGrant } from "../../../lib/permissions";
import { listMcpTools, validateMcpUrl } from "../../../lib/mcp";
import { privateConnection } from "../../../lib/tools";
import { executeSandboxTool } from "../../../lib/sandbox";
import {
  SkillParameterSchema,
  skillVersionHash,
  type SkillLearning,
} from "../../../lib/skill-contract";
import {
  stamp,
  type Agent,
  type Approval,
  type Artifact,
  type CalendarItem,
  type Entity,
  type EntityKind,
  type EvaluationResult,
  type Grant,
  type McpConnection,
  type Memory,
  type Message,
  type Room,
  type Store,
  type Task,
  type Trace,
} from "../../../lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ path: string[] }> };
type StoredMcp = McpConnection & {
  encryptedHeaders?: string;
  headerNames?: string[];
};
const changed = () => new Date().toISOString();
const idSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[\p{L}\p{N}_-]+$/u, "Invalid ID format");
const toolSchema = z
  .string()
  .max(220)
  .refine(
    (value) =>
      DEFAULT_TOOLS.includes(value) ||
      value === "mcp.*" ||
      /^mcp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/.test(value),
    "Tool name is not on the allowlist",
  );
const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((value) => !/[\s@]/u.test(value), "Agent names cannot contain spaces or @");
const agentInput = z
  .object({
    name: nameSchema,
    role: z.string().trim().min(1).max(160),
    instructions: z.string().trim().min(1).max(12000),
    color: z.string().max(30).default("sage"),
    tools: z.array(toolSchema).max(80).default(DEFAULT_TOOLS),
    model: z.string().trim().max(150).optional(),
  })
  .strict();
const roomInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    agentIds: z.array(idSchema).min(1).max(30),
  })
  .strict();
const messageInput = z
  .object({
    content: z.string().trim().min(1).max(20000),
    requestId: z.string().min(1).max(160),
  })
  .strict();
const headersSchema = z
  .record(
    z.string().regex(/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/),
    z.string().max(8000),
  )
  .refine(
    (value) =>
      Object.keys(value).length <= 20 &&
      Object.entries(value).every(
        ([name, value]) =>
          !/[\r\n]/.test(name + value) &&
          !/^(host|connection|content-length|transfer-encoding|cookie)$/i.test(
            name,
          ),
      ),
    "A header contains an invalid name or character",
  );
const mcpInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    url: z.string().url().max(2000),
    enabled: z.boolean().default(true),
    headers: headersSchema.optional(),
    allowedTools: z.array(z.string().min(1).max(180)).max(300).default([]),
  })
  .strict();
const calendarInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(4000),
    dueAt: z.iso.datetime({ offset: true }),
    roomId: idSchema,
    agentId: idSchema,
  })
  .strict();

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new HttpError(
      400,
      `Invalid input: ${result.error.issues[0]?.message || "Check the value and try again"}`,
    );
  return result.data;
}
async function input<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  return parsed(schema, await body(request));
}
async function owned<T extends Entity>(
  store: Store,
  kind: EntityKind,
  id: string,
  ownerId: string,
): Promise<T> {
  parsed(idSchema, id);
  const value = await store.get<T>(kind, id, ownerId);
  if (!value) throw new HttpError(404, "This item could not be found or you do not have access");
  return value;
}
async function roomMembers(
  store: Store,
  owner: string,
  ids: string[],
): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length !== ids.length) throw new HttpError(400, "Room members must be unique");
  for (const id of unique) {
    const agent = await owned<Agent>(store, "agent", id, owner);
    if (!agent.enabled) throw new HttpError(400, "Disabled agents cannot join a room");
  }
  return unique;
}
async function reserveAgentName(
  store: Store,
  owner: string,
  name: string,
  agentId: string,
) {
  const normalized = name.normalize("NFKC").toLocaleLowerCase();
  if (
    (await store.list<Agent>("agent", owner)).some(
      (agent) =>
        agent.id !== agentId &&
        agent.name.normalize("NFKC").toLocaleLowerCase() === normalized,
    )
  )
    throw new HttpError(409, "That agent name is taken. Choose another name.");
  const key = "agent-name-" + digest({ owner, name: normalized }).slice(0, 36);
  await store.mutate<Entity & { agentId: string }>(
    "settings",
    key,
    owner,
    (old) => {
      if (old && old.agentId !== agentId)
        throw new HttpError(409, "An agent with that name already exists");
      return old ?? { ...stamp(owner, key), agentId };
    },
  );
}
function safeMcp(value: StoredMcp) {
  return {
    id: value.id,
    ownerId: value.ownerId,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    name: value.name,
    url: value.url,
    enabled: value.enabled,
    allowedTools: value.allowedTools,
    hasHeaders: Boolean(value.encryptedHeaders),
    headerNames: value.headerNames || [],
  };
}
function safeData(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[Nesting limit reached]";
  if (typeof value === "string")
    return value.replace(
      /(?:\bsk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9_.-]+)/g,
      "[Secret redacted]",
    );
  if (Array.isArray(value))
    return value.map((item) => safeData(item, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        /^(?:apiKey|encryptedKey|encryptedHeaders|password|authorization|secret|token)$/i.test(
          key,
        )
          ? "[Redacted]"
          : safeData(item, depth + 1),
      ]),
    );
  return value;
}
function relativePath(value: string): string {
  if (
    value.length > 500 ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value.split("/").includes("..")
  )
    throw new HttpError(400, "The file path must be inside the agent workspace");
  return value.replace(/^\.\//, "").replace(/\/$/, "") || ".";
}
function cookie(value: string, request: Request, expired = false) {
  const publicUrl = new URL(process.env.ROOST_PUBLIC_URL || request.url);
  const secure = publicUrl.protocol === "https:";
  if (process.env.NODE_ENV === "production" && !secure && !["localhost", "127.0.0.1", "[::1]"].includes(publicUrl.hostname))
    throw new HttpError(503, "Configure an HTTPS address for public access");
  const path = process.env.NEXT_PUBLIC_BASE_PATH || "/";
  return `${COOKIE}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${expired ? 0 : 7 * 86400}${secure ? "; Secure" : ""}`;
}
async function authenticateRoute(request: Request): Promise<Response> {
  try {
    checkOrigin(request);
    if (request.method === "POST") {
      const value = await input(
        request,
        z.object({ password: z.string().min(1).max(1024) }).strict(),
      );
      const expected = process.env.ROOST_ACCESS_PASSWORD;
      if (!expected) throw new HttpError(503, "Set an access password before signing in");
      const store = await getStore();
      const rateId = "login-rate-" + OWNER;
      const rate = await store.mutate<
        Entity & { count: number; window: number }
      >("settings", rateId, OWNER, (old) => {
        const now = Date.now();
        const current =
          old && now - old.window < 15 * 60_000
            ? old
            : { ...stamp(OWNER, rateId), count: 0, window: now };
        if (current.count >= 30)
          throw new HttpError(429, "Too many sign-in attempts. Try again later.");
        return { ...current, count: current.count + 1, updatedAt: changed() };
      });
      if (!equalSecret(value.password, expected))
        throw new HttpError(401, "Incorrect access password");
      await store.mutate<Entity & { count: number; window: number }>(
        "settings",
        rateId,
        OWNER,
        (old) => (old ? { ...old, count: 0, updatedAt: changed() } : rate),
      );
      const token = await issueSession();
      return Response.json(
        { authenticated: true },
        {
          headers: {
            "Set-Cookie": cookie(token, request),
            "Cache-Control": "no-store",
          },
        },
      );
    }
    if (request.method === "DELETE") {
      const optional = auth as typeof auth & {
        revokeSession?: (request: Request) => Promise<void>;
      };
      if (optional.revokeSession) await optional.revokeSession(request);
      return Response.json(
        { authenticated: false },
        {
          headers: {
            "Set-Cookie": cookie("", request, true),
            "Cache-Control": "no-store",
          },
        },
      );
    }
    throw new HttpError(405, "Unsupported operation");
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 400;
    return Response.json(
      { error: error instanceof HttpError ? error.message : "Sign-in request did not complete" },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }
}

async function readUpload(request: Request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > 1_150_000) throw new HttpError(413, "Files must be 1 MB or smaller");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "No file was received");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      if (size > 1_150_000) {
        await reader.cancel();
        throw new HttpError(413, "Files must be 1 MB or smaller");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  const temporary = new Response(bytes, {
    headers: { "Content-Type": request.headers.get("content-type") || "" },
  });
  try {
    return await temporary.formData();
  } catch {
    throw new HttpError(400, "Invalid upload format");
  }
}

async function dispatch(request: Request, context: Context): Promise<Response> {
  const { path: segments } = await context.params;
  const method = request.method;
  const [resource, id, sub] = segments;
  const url = new URL(request.url);
  if (segments.length === 1 && resource === "auth")
    return authenticateRoute(request);
  if (segments.length === 1 && resource === "health" && method === "GET")
    return Response.json(
      { ok: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  return api(request, async (owner) => {
    const store = await getStore();
    if (resource === "bootstrap" && segments.length === 1 && method === "GET") {
      await seedWorkspace(store, owner);
      const [
        agents,
        rooms,
        tasks,
        approvals,
        memories,
        calendar,
        evaluations,
        settings,
        health,
        metrics,
      ] = await Promise.all([
        store.list<Agent>("agent", owner),
        store.list<Room>("room", owner),
        store.list<Task>("task", owner),
        store.list<Approval>("approval", owner),
        store.list<Memory>("memory", owner),
        store.list<CalendarItem>("calendar", owner),
        store.list<EvaluationResult>("evaluation", owner),
        publicSettings(store, owner),
        getHealth(store),
        getMetrics(store, owner),
      ]);
      return safeData({
        authenticated: true,
        agents,
        rooms,
        tasks,
        approvals,
        memories,
        calendar,
        evaluations,
        settings,
        health,
        metrics,
      });
    }
    if (resource === "agents" && segments.length <= 2) {
      if (!id && method === "GET") return store.list<Agent>("agent", owner);
      if (!id && method === "POST") {
        const value = await input(request, agentInput);
        const agentId =
          "agent-" +
          digest({
            owner,
            name: value.name.normalize("NFKC").toLocaleLowerCase(),
          }).slice(0, 32);
        await reserveAgentName(store, owner, value.name, agentId);
        return store.mutate<Agent>("agent", agentId, owner, (old) => {
          if (old) throw new HttpError(409, "An agent with that name already exists");
          return {
            ...stamp(owner, agentId),
            ...value,
            slug: value.name
              .normalize("NFKC")
              .toLocaleLowerCase()
              .replace(/[^\p{L}\p{N}_-]/gu, "-"),
            enabled: true,
          };
        });
      }
      if (id && method === "PATCH") {
        const value = await input(
          request,
          agentInput
            .partial()
            .extend({
              enabled: z.boolean().optional(),
              color: z.string().max(30).optional(),
              tools: z.array(toolSchema).max(80).optional(),
            })
            .strict(),
        );
        const existing = await owned<Agent>(store, "agent", id, owner);
        if (value.name) await reserveAgentName(store, owner, value.name, id);
        return store.mutate<Agent>("agent", id, owner, (old) => {
          if (!old) throw new HttpError(404, "Agent not found");
          return {
            ...old,
            ...value,
            slug: value.name
              ? value.name
                  .normalize("NFKC")
                  .toLocaleLowerCase()
                  .replace(/[^\p{L}\p{N}_-]/gu, "-")
              : existing.slug,
            updatedAt: changed(),
          };
        });
      }
    }
    if (resource === "rooms" && segments.length <= 3) {
      if (!id && method === "GET") return store.list<Room>("room", owner);
      if (!id && method === "POST") {
        const value = await input(request, roomInput);
        await roomMembers(store, owner, value.agentIds);
        return store.put("room", {
          ...stamp(owner, randomUUID()),
          ...value,
          archived: false,
        });
      }
      if (id && segments.length === 2 && method === "PATCH") {
        const value = await input(
          request,
          roomInput
            .partial()
            .extend({ archived: z.boolean().optional() })
            .strict(),
        );
        await owned<Room>(store, "room", id, owner);
        if (value.agentIds) await roomMembers(store, owner, value.agentIds);
        return store.mutate<Room>("room", id, owner, (old) => {
          if (!old) throw new HttpError(404, "Room not found");
          return { ...old, ...value, updatedAt: changed() };
        });
      }
      if (id && sub === "messages") {
        const room = await owned<Room>(store, "room", id, owner);
        if (method === "GET")
          return safeData(
            (await store.list<Message>("message", owner))
              .filter((message) => message.roomId === room.id)
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
              .slice(-1000),
          );
        if (method === "POST") {
          if (room.archived) throw new HttpError(409, "This room is archived");
          const value = await input(request, messageInput);
          return createTask(store, owner, { roomId: id, ...value });
        }
      }
    }
    if (resource === "tasks" && id && segments.length === 2) {
      await owned<Task>(store, "task", id, owner);
      if (method === "GET")
        return safeData(await getTaskDetail(store, owner, id));
      if (method === "POST") {
        const value = await input(
          request,
          z
            .object({
              action: z.enum(["cancel", "retry", "reconcile", "feedback"]),
              result: z
                .object({
                  ok: z.boolean(),
                  output: z.string().trim().min(1).max(5000),
                })
                .strict()
                .optional(),
              manualMinutes: z.number().finite().min(0).max(10080).optional(),
            })
            .strict(),
        );
        if (value.action === "feedback") {
          if (value.manualMinutes === undefined)
            throw new HttpError(400, "Enter the estimated time to complete the task manually");
          return store.mutate<Task>("task", id, owner, (old) => {
            if (!old) throw new HttpError(404, "Task not found");
            if (old.status !== "completed" || old.evaluation)
              throw new HttpError(409, "Only completed everyday tasks can be recorded");
            return {
              ...old,
              manualMinutes: value.manualMinutes,
              updatedAt: changed(),
            };
          });
        }
        if (value.action === "cancel") return cancelTask(store, owner, id);
        if (value.action === "retry") return retryTask(store, owner, id);
        if (!value.result) throw new HttpError(400, "Enter the outcome you verified");
        return reconcileTask(store, owner, id, value.result);
      }
    }
    if (
      resource === "approvals" &&
      id &&
      segments.length === 2 &&
      method === "POST"
    ) {
      const value = await input(
        request,
        z
          .object({
            decision: z.enum(["approve", "deny"]),
            scope: z.enum(["once", "session", "permanent"]),
          })
          .strict(),
      );
      await owned<Approval>(store, "approval", id, owner);
      const approval = await decideApproval(
        store,
        owner,
        id,
        value.decision,
        value.scope,
      );
      await resumeApproval(store, owner, approval.id);
      return safeData(approval);
    }
    if (resource === "grants" && segments.length <= 2) {
      if (!id && method === "GET")
        return safeData(await store.list<Grant>("grant", owner));
      if (id && method === "DELETE") {
        await owned<Grant>(store, "grant", id, owner);
        await revokeGrant(store, owner, id);
        return { revoked: true };
      }
    }
    if (resource === "skill-learning" && segments.length === 1 && method === "GET") {
      const rows = await store.list<SkillLearning>("skill_learning", owner);
      return safeData(rows
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 100)
        .map((row) => ({
          id: row.id,
          taskId: row.taskId,
          agentId: row.agentId,
          state: row.state,
          reason: row.reason,
          checks: row.checks,
          skillId: row.skillId,
          skillName: row.proposal?.name || undefined,
          sourceTaskTitle: row.source?.prompt.slice(0, 160),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })));
    }
    if (resource === "memories" && segments.length <= 2) {
      if (id === "consolidate" && method === "POST")
        return consolidateMemories(store, owner);
      if (!id && method === "GET") {
        const query = parsed(
          z.string().max(4000),
          url.searchParams.get("q") || "",
        );
        const kind = url.searchParams.get("kind");
        if (kind && !["episodic", "semantic", "procedural"].includes(kind))
          throw new HttpError(400, "Invalid memory type");
        let rows: Memory[];
        if (query) {
          let vector: {} = {};
          try {
            vector = await embedText(store, owner, query);
          } catch {}
          const agents = await store.list<Agent>("agent", owner);
          const groups = await Promise.all(
            [undefined, ...agents.map((agent) => agent.id)].map((agentId) =>
              searchMemories(store, {
                ownerId: owner,
                agentId,
                query,
                ...vector,
                limit: 40,
              }),
            ),
          );
          rows = [
            ...new Map(groups.flat().map((row) => [row.id, row])).values(),
          ];
        } else rows = await store.list<Memory>("memory", owner);
        return rows
          .filter((row) => !kind || row.kind === kind)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 300);
      }
      if (!id && method === "POST") {
        const raw = await body(request);
        const common = { agentId: idSchema.optional() };
        const value = parsed(
          z.discriminatedUnion("kind", [
            z
              .object({
                kind: z.literal("semantic"),
                content: z.string().trim().min(1).max(12000),
                ...common,
              })
              .strict(),
            z
              .object({
                kind: z.literal("procedural"),
                name: z.string().trim().min(1).max(180),
                description: z.string().trim().min(1).max(4000),
                script: z.string().trim().min(1).max(100000),
                language: z.enum(["python", "javascript", "shell"]),
                approved: z.boolean().default(false),
                ...common,
              })
              .strict(),
          ]),
          raw,
        );
        if (value.agentId)
          await owned<Agent>(store, "agent", value.agentId, owner);
        const sourceIds = ["manual-" + randomUUID()];
        if (value.kind === "semantic")
          return saveSemantic(store, {
            ownerId: owner,
            agentId: value.agentId,
            content: value.content,
            sourceIds,
            ...(await embedText(store, owner, value.content)),
          });
        return saveSkill(store, { ownerId: owner, ...value, sourceIds });
      }
      if (id && method === "PATCH") {
        const value = await input(
          request,
          z
            .object({
              approved: z.boolean().optional(),
              script: z.string().min(1).max(100000).optional(),
              language: z.enum(["python", "javascript", "shell"]).optional(),
              parameters: z.array(SkillParameterSchema).max(16).optional(),
              inputDescription: z.string().min(1).max(4000).optional(),
              outputDescription: z.string().min(1).max(4000).optional(),
              exampleInput: z.record(z.string(), z.unknown()).optional(),
              expectedUpdatedAt: z.string().min(1),
            })
            .strict()
            .refine((value) => Object.keys(value).some((key) => key !== "expectedUpdatedAt"), "Select a field to update"),
        );
        await owned<Memory>(store, "memory", id, owner);
        return store.mutate<Memory>("memory", id, owner, (old) => {
          if (!old?.skill || old.kind !== "procedural")
            throw new HttpError(400, "This memory does not contain a skill script");
          if (old.updatedAt !== value.expectedUpdatedAt)
            throw new HttpError(409, "The script has changed. Review it again before confirming.");
          const { expectedUpdatedAt: _, approved, ...edits } = value;
          const skill = { ...old.skill, ...edits };
          const edited = Object.keys(edits).some((key) =>
            JSON.stringify(edits[key as keyof typeof edits]) !== JSON.stringify(old.skill![key as keyof typeof edits]));
          if (approved === true && edited)
            throw new HttpError(409, "Save your changes before reviewing this version");
          if (approved === true && skill.learned && (
            skill.runtime !== "isolated-json-v1" || skill.language !== "javascript" ||
            !skill.parameters || !skill.inputDescription || !skill.outputDescription ||
            skillVersionHash({ script: skill.script, parameters: skill.parameters, inputDescription: skill.inputDescription, outputDescription: skill.outputDescription }) !== skill.learned.versionHash
          ))
            throw new HttpError(409, "The skill has changed and must pass automatic validation again");
          return {
            ...old,
            skill: { ...skill, approved: edited ? false : approved ?? old.skill.approved },
            updatedAt: changed(),
          };
        });
      }
      if (id && method === "DELETE") {
        await owned<Memory>(store, "memory", id, owner);
        await store.remove("memory", id, owner);
        return { deleted: true };
      }
    }
    if (resource === "calendar" && segments.length <= 2) {
      if (!id && method === "GET")
        return store.list<CalendarItem>("calendar", owner);
      if (!id && method === "POST") {
        const value = await input(request, calendarInput);
        const room = await owned<Room>(store, "room", value.roomId, owner);
        const agent = await owned<Agent>(store, "agent", value.agentId, owner);
        if (
          room.archived ||
          !agent.enabled ||
          !room.agentIds.includes(agent.id)
        )
          throw new HttpError(400, "Select an active agent from the room");
        if (new Date(value.dueAt).getTime() <= Date.now())
          throw new HttpError(400, "The scheduled time must be in the future");
        return store.put("calendar", {
          ...stamp(owner, randomUUID()),
          ...value,
          status: "scheduled",
        } as CalendarItem);
      }
      if (id && method === "DELETE") {
        await owned<CalendarItem>(store, "calendar", id, owner);
        return store.mutate<CalendarItem>("calendar", id, owner, (old) => {
          if (!old) throw new HttpError(404, "Calendar entry not found");
          if (old.status === "completed")
            throw new HttpError(
              409,
              "This reminder has already fired. Open the task to review or stop remaining steps.",
            );
          return { ...old, status: "cancelled", updatedAt: changed() };
        });
      }
    }
    if (resource === "settings" && segments.length === 1) {
      if (method === "GET") return publicSettings(store, owner);
      if (method === "PATCH")
        return updateSettings(
          store,
          owner,
          await input(
            request,
            z
              .object({
                model: z.string().trim().min(1).max(150).optional(),
                baseUrl: z.string().url().max(2000).optional(),
                apiKey: z.string().max(12000).optional(),
                embeddingModel: z.string().trim().min(1).max(150).optional(),
              })
              .strict(),
          ),
        );
    }
    if (resource === "mcp" && segments.length <= 3) {
      if (!id && method === "GET")
        return (await store.list<StoredMcp>("mcp", owner)).map(safeMcp);
      if (!id && method === "POST") {
        const value = await input(request, mcpInput);
        validateMcpUrl(value.url);
        const { headers, ...rest } = value;
        const connection: StoredMcp = {
          ...stamp(owner, randomUUID()),
          ...rest,
          allowedTools: [...new Set(value.allowedTools)],
          encryptedHeaders:
            headers && Object.keys(headers).length
              ? await encrypt(JSON.stringify(headers))
              : undefined,
          headerNames: Object.keys(headers || {}),
        };
        return safeMcp(await store.put("mcp", connection));
      }
      if (id && sub === "tools" && method === "GET") {
        const connection = await owned<StoredMcp>(store, "mcp", id, owner);
        return listMcpTools(await privateConnection(connection));
      }
      if (id && segments.length === 2 && method === "PATCH") {
        const value = await input(
          request,
          mcpInput
            .partial()
            .extend({
              enabled: z.boolean().optional(),
              allowedTools: z
                .array(z.string().min(1).max(180))
                .max(300)
                .optional(),
            })
            .strict(),
        );
        const old = await owned<StoredMcp>(store, "mcp", id, owner);
        if (value.url) validateMcpUrl(value.url);
        const { headers, ...rest } = value;
        return safeMcp(
          await store.put("mcp", {
            ...old,
            ...rest,
            updatedAt: changed(),
            ...(headers
              ? {
                  encryptedHeaders: Object.keys(headers).length
                    ? await encrypt(JSON.stringify(headers))
                    : undefined,
                  headerNames: Object.keys(headers),
                }
              : {}),
          }),
        );
      }
    }
    if (resource === "files" && segments.length <= 2) {
      if (method === "GET" && (!id || id === "download")) {
        const agentId = parsed(idSchema, url.searchParams.get("agentId"));
        await owned<Agent>(store, "agent", agentId, owner);
        const path = relativePath(url.searchParams.get("path") || ".");
        const result = await executeSandboxTool({
          ownerId: owner,
          agentId,
          taskId: "file-browser",
          actionId: randomUUID(),
          name: id === "download" ? "file.read" : "file.list",
          args: { path, ...(id === "download" ? { encoding: "base64" } : {}) },
        });
        if (!result.ok)
          throw new HttpError(
            503,
            typeof result.output === "string"
              ? result.output
              : "The file is temporarily unavailable",
          );
        if (id === "download") {
          const output = parsed(
            z.object({
              content: z.string().max(1_500_000),
              encoding: z.literal("base64"),
              mimeType: z.string().optional(),
            }),
            result.output,
          );
          const filename = path.split("/").at(-1) || "download";
          return new Response(Buffer.from(output.content, "base64"), {
            headers: {
              "Content-Type": output.mimeType || "application/octet-stream",
              "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(filename)}`,
              "Cache-Control": "private, no-store",
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": "sandbox; default-src 'none'",
            },
          });
        }
        const output = result.output as {
          files?: {
            name: string;
            path: string;
            size: number;
            type?: string;
            isDirectory?: boolean;
          }[];
        };
        const artifacts = (
          await store.list<Artifact>("artifact", owner)
        ).filter((artifact) => artifact.agentId === agentId);
        return {
          files: (output.files || []).map((file) => ({
            ...file,
            isDirectory: file.type === "directory" || file.isDirectory === true,
          })),
          artifacts,
        };
      }
      if (!id && method === "POST") {
        const form = await readUpload(request);
        const agentId = parsed(idSchema, form.get("agentId"));
        await owned<Agent>(store, "agent", agentId, owner);
        const path = relativePath(String(form.get("path") || "."));
        const file = form.get("file");
        if (!(file instanceof File) || !file.name || file.size > 1_000_000)
          throw new HttpError(413, "Select a file of 1 MB or less");
        if (
          /[\\/\0]/.test(file.name) ||
          file.name === "." ||
          file.name === ".."
        )
          throw new HttpError(400, "Invalid file name");
        const bytes = Buffer.from(await file.arrayBuffer());
        const hash = digest({
          owner,
          agentId,
          path,
          name: file.name,
          content: bytes.toString("base64"),
        });
        const actionId = "upload-" + hash.slice(0, 40);
        const artifactId = "artifact-" + hash.slice(0, 40);
        const existing = await store.get<Artifact>(
          "artifact",
          artifactId,
          owner,
        );
        if (existing) return existing;
        const target =
          (path === "." ? "" : path + "/") +
          hash.slice(0, 10) +
          "-" +
          file.name;
        const result = await executeSandboxTool({
          ownerId: owner,
          agentId,
          taskId: "file-upload",
          actionId,
          name: "file.write",
          args: {
            path: target,
            content: bytes.toString("base64"),
            encoding: "base64",
          },
        });
        if (!result.ok)
          throw new HttpError(
            result.uncertain ? 409 : 503,
            typeof result.output === "string"
              ? result.output
              : "Upload not confirmed. Check the agent workspace.",
          );
        return store.put("artifact", {
          ...stamp(owner, artifactId),
          agentId,
          name: file.name,
          path: target,
          size: file.size,
          mimeType: file.type || "application/octet-stream",
        } as Artifact);
      }
    }
    if (resource === "evaluations" && segments.length === 1) {
      if (method === "GET")
        return store.list<EvaluationResult>("evaluation", owner);
      if (method === "POST") {
        const value = await input(
          request,
          z.object({ mode: z.enum(["contract", "live"]) }).strict(),
        );
        return queueEvaluation(store, owner, value.mode);
      }
    }
    throw new HttpError(404, "Endpoint not found");
  });
}

export const GET = dispatch;
export const POST = dispatch;
export const PATCH = dispatch;
export const DELETE = dispatch;
