import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";

// UI contract fixtures: every API call is intercepted; no model or external tool runs.
const origin = process.env.ROOST_UI_ORIGIN || "http://127.0.0.1:3190";
const base = process.env.NEXT_PUBLIC_BASE_PATH || "";
const createdAt = "2026-11-11T15:00:00.000Z";
const entity = (id) => ({
  id,
  ownerId: "fixture-owner",
  createdAt,
  updatedAt: createdAt,
});
const agents = [
  {
    ...entity("agent-coordinator"),
    name: "Coordinator",
    slug: "steward",
    role: "Task coordination",
    instructions: "Delegate work and summarise results.",
    color: "sage",
    enabled: true,
    tools: [],
  },
  {
    ...entity("agent-calendar"),
    name: "Calendar",
    slug: "calendar",
    role: "Scheduling and reminders",
    instructions: "Schedule a task",
    color: "sage",
    enabled: true,
    tools: ["calendar.list", "calendar.create"],
  },
  {
    ...entity("agent-files"),
    name: "Files",
    slug: "files",
    role: "File management and delivery",
    instructions: "Organise files",
    color: "apricot",
    enabled: true,
    tools: ["file.list", "file.read"],
  },
  {
    ...entity("agent-research"),
    name: "Research",
    slug: "research",
    role: "Research and source verification",
    instructions: "Research materials",
    color: "lavender",
    enabled: true,
    tools: ["browser.open", "browser.snapshot"],
  },
];
const room = {
  ...entity("room-1"),
  name: "My workspace",
  agentIds: agents.map((a) => a.id),
  archived: false,
};
const data = {
  authenticated: true,
  agents,
  rooms: [room],
  tasks: [],
  approvals: [],
  memories: [],
  calendar: [],
  evaluations: [],
  settings: {
    model: "fixture-model",
    baseUrl: "https://example.invalid/v1",
    hasApiKey: false,
  },
  health: {
    model: false,
    database: "fixture",
    redis: false,
    workflow: false,
    sandbox: false,
    details: ["This test uses isolated data and does not run live tasks."],
  },
  metrics: { completedTasks: 0, manualMinutesSaved: null },
};
const messages = [];
const requests = [];
const decisions = [];
let rejectFirst = true;
const task = {
  ...entity("task-1"),
  roomId: room.id,
  requestId: "",
  prompt: "",
  status: "waiting_approval",
  stack: [{ agentId: "agent-files", assignment: "Organise files" }],
  turns: 1,
  maxTurns: 32,
  cancelRequested: false,
  evaluation: false,
};
const approval = {
  ...entity("approval-1"),
  taskId: task.id,
  roomId: room.id,
  agentId: "agent-files",
  action: {
    id: "action-1",
    name: "file.delete",
    args: { path: "sample-copy.txt" },
    agentId: "agent-files",
  },
  fingerprint: "fixture",
  reason: "Confirm the target before deleting this file.",
  status: "pending",
};
let browser;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = await chromium.launch({ headless: true, channel: "msedge" });
}
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
});
const page = await context.newPage();
const errors = [];
let signedIn = false;
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/**", async (route) => {
  const request = route.request();
  const path = new URL(request.url()).pathname.replace(base, "");
  const method = request.method();
  const json = (body, status = 200) =>
    route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  if (path === "/api/bootstrap") return json(signedIn ? data : { authenticated: false });
  if (path === "/api/auth" && method === "POST") {
    assert.equal(request.postDataJSON().password, "fixture-password");
    signedIn = true;
    return json({ authenticated: true });
  }
  if (path === `/api/rooms/${room.id}/messages` && method === "GET")
    return json(messages);
  if (path === `/api/rooms/${room.id}/messages` && method === "POST") {
    const body = request.postDataJSON();
    requests.push(body);
    if (rejectFirst) {
      rejectFirst = false;
      return json({ error: "Test connection interrupted. Try again." }, 503);
    }
    task.requestId = body.requestId;
    task.prompt = body.content;
    data.tasks = [task];
    data.approvals = [approval];
    const message = {
      ...entity("message-1"),
      roomId: room.id,
      role: "user",
      content: body.content,
      taskId: task.id,
    };
    messages.push(message);
    return json({ task, message });
  }
  if (path === `/api/tasks/${task.id}`)
    return json({
      task,
      events: [
        {
          ...entity("event-1"),
          taskId: task.id,
          roomId: room.id,
          agentId: "agent-files",
          sequence: 1,
          type: "approval",
          summary: "Confirm deletion of a duplicate before organising the files",
          data: { path: "sample-copy.txt" },
        },
      ],
    });
  if (path === `/api/approvals/${approval.id}` && method === "POST") {
    decisions.push(request.postDataJSON());
    approval.status = "approved";
    data.approvals = [];
    task.status = "running";
    return json(approval);
  }
  if (path === "/api/memories" || path === "/api/skill-learning") return json([]);
  if (path === "/api/grants") return json([]);
  if (path === "/api/mcp") return json([]);
  if (path === "/api/files")
    return json({
      files: [
        {
          name: "research-notes.txt",
          path: "research-notes.txt",
          size: 420,
          isDirectory: false,
        },
      ],
      artifacts: [],
    });
  if (path === "/api/calendar") return json([]);
  if (path === "/api/evaluations") return json([]);
  return json({ error: `Missing UI fixture: ${method} ${path}` }, 404);
});

try {
  await page.goto(`${origin}${base}`, { waitUntil: "networkidle" });
  assert.equal(await page.locator("html").getAttribute("lang"), "en-GB");
  await page.getByLabel("Access password").fill("fixture-password");
  await page.getByRole("button", { name: "Open workspace", exact: true }).click();
  await page.getByRole("heading", { name: "What would you like to work on?" }).waitFor();
  await mkdir(".data/ui-check", { recursive: true });
  await page.screenshot({ path: ".data/ui-check/desktop.png", fullPage: true });
  const textarea = page.getByRole("textbox", { name: "Message your agents" });
  await textarea.fill("@Files Organise the files in the workspace");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await page.getByText("Test connection interrupted. Try again.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  await page.getByText("Approval required", { exact: true }).waitFor();
  assert.equal(requests.length, 2);
  assert.equal(
    requests[0].requestId,
    requests[1].requestId,
    "An uncertain send must preserve the request ID",
  );
  await page.locator('select[id^="scope-"]').selectOption("session");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.waitForTimeout(100);
  assert.equal(decisions[0].scope, "session");
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  for (const [label, heading] of [
    ["Tasks", "Tasks"],
    ["Memory and skills", "Memory and skills"],
    ["Files", "Files"],
    ["Calendar", "Calendar"],
    ["Evaluations", "Evaluations"],
  ]) {
    await nav.getByRole("button", { name: new RegExp("^" + label) }).click();
    await page
      .getByRole("heading", { name: heading, exact: true, level: 1 })
      .waitFor();
  }
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("heading", { name: "Settings", exact: true, level: 1 })
    .waitFor();
  await nav.getByRole("button", { name: "Chat", exact: true }).click();
  await page.getByRole("button", { name: "Chat members", exact: true }).click();
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  await page
    .getByLabel("Instructions", { exact: true })
    .fill("Review the source files, then organise the results.");
  assert.equal(
    await page
      .locator("textarea")
      .filter({ visible: true })
      .last()
      .inputValue(),
    "Review the source files, then organise the results.",
  );
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(350);
  await page.screenshot({
    path: ".data/ui-check/mobile-chat.png",
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
    "Mobile layout overflow",
  );
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await nav.getByRole("button", { name: "Files", exact: true }).click();
  await page.getByText("research-notes.txt", { exact: true }).first().waitFor();
  await page.waitForTimeout(350);
  await page.screenshot({
    path: ".data/ui-check/mobile-files.png",
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
    "Mobile files overflow",
  );
  for (const view of ["Memory and skills", "Calendar", "Evaluations", "Tasks", "Settings"]) {
    await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    const panel = view === "Settings" ? page.locator(".sidebar") : nav;
    await panel.getByRole("button", { name: new RegExp("^" + view + "(?:\\s|$)") }).click();
    await page.getByRole("heading", { name: view, level: 1, exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("main.main-content").innerText(), /\p{Script=Han}/u);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Mobile overflow in ${view}`);
  }
  assert.deepEqual(errors, [], "Browser errors");
  console.log(
    JSON.stringify(
      {
        status: "passed",
        mode: "isolated UI fixture",
        checks: [
          "English sign-in and page language",
          "desktop navigation",
          "send retry requestId",
          "approval scope",
          "modal focus",
          "mobile layout",
          "English mobile navigation and page text",
          "browser errors",
        ],
        screenshots: ["desktop.png", "mobile-chat.png", "mobile-files.png"],
      },
      null,
      2,
    ),
  );
} finally {
  await context.close();
  await browser.close();
}
