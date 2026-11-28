"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Archive,
  BookOpen,
  Bot,
  CalendarDays,
  ChevronRight,
  CircleHelp,
  ClipboardCheck,
  FolderOpen,
  Leaf,
  ListChecks,
  Loader2,
  LogOut,
  Menu,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  Agent,
  Approval,
  CalendarItem,
  EvaluationResult,
  Memory,
  Room,
  Task,
} from "../lib/types";
import { API_BASE, api, ApiError, errorMessage } from "./api";
import { activeStatuses, Avatar, InlineError, Modal, Spinner } from "./ui";
import ChatView from "./ChatView";
import AgentDialog from "./AgentDialog";
import { TasksView } from "./TaskPanel";
import MemoryView from "./MemoryView";
import FilesView from "./FilesView";
import CalendarView from "./CalendarView";
import SettingsView, { type Health, type PublicSettings } from "./SettingsView";
import EvaluationsView from "./EvaluationsView";

type View =
  | "chat"
  | "tasks"
  | "memory"
  | "files"
  | "calendar"
  | "settings"
  | "evaluations";
interface Bootstrap {
  authenticated: boolean;
  agents: Agent[];
  rooms: Room[];
  tasks: Task[];
  approvals: Approval[];
  memories: Memory[];
  calendar: CalendarItem[];
  evaluations: EvaluationResult[];
  settings: PublicSettings;
  health: Health;
  metrics: { completedTasks: number; manualMinutesSaved: number | null };
}
const navigation: [View, string, typeof MessageSquare][] = [
  ["chat", "Chat", MessageSquare],
  ["tasks", "Tasks", ListChecks],
  ["memory", "Memory and skills", BookOpen],
  ["files", "Files", FolderOpen],
  ["calendar", "Calendar", CalendarDays],
  ["evaluations", "Evaluations", ClipboardCheck],
];

function Login({ onLogin }: { onLogin: () => Promise<void> }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/api/auth", { method: "POST", body: { password } });
      setPassword("");
      await onLogin();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="login-page">
      <div className="login-art" aria-hidden="true">
        <div className="orbit orbit-one" />
        <div className="orbit orbit-two" />
        <span className="login-leaf">
          <Leaf size={62} strokeWidth={1.2} />
        </span>
      </div>
      <div className="login-card">
        <a className="brand" href={API_BASE || "/"}>
          <span className="brand-mark">
            <Leaf size={25} />
          </span>
          <span>Roost</span>
        </a>
        <span className="eyebrow">Personal workspace</span>
        <h1>Welcome back</h1>
        <p>Sign in to access your chats, tasks and agents.</p>
        <form onSubmit={submit}>
          <label className="field-label" htmlFor="access-password">
            Access password
            <input
              id="access-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoFocus
              placeholder="Enter your workspace password"
            />
          </label>
          <InlineError error={error} />
          <button
            className="button primary"
            disabled={busy || !password}
            type="submit"
          >
            {busy ? (
              <Loader2 className="spin" size={17} />
            ) : (
              <ShieldCheck size={17} />
            )}
            Open workspace
          </button>
        </form>
        <small>Your saved tasks will be waiting for you.</small>
      </div>
    </main>
  );
}

export default function Workbench() {
  const [data, setData] = useState<Bootstrap | null>(null);
  const [authentication, setAuthentication] = useState<
    "loading" | "required" | "ready"
  >("loading");
  const [error, setError] = useState("");
  const [view, setView] = useState<View>("chat");
  const [roomId, setRoomId] = useState("");
  const [sidebar, setSidebar] = useState(false);
  const [agentDialog, setAgentDialog] = useState<"manage" | "invite" | null>(
    null,
  );
  const [newRoom, setNewRoom] = useState(false);
  const [roomName, setRoomName] = useState("");
  const [roomMembers, setRoomMembers] = useState<string[]>([]);
  const [editingRoom, setEditingRoom] = useState<Room | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [help, setHelp] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const result = await api<Bootstrap>("/api/bootstrap");
      if (!result.authenticated) {
        setAuthentication("required");
        return;
      }
      setData(result);
      setAuthentication("ready");
      setError("");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setAuthentication("required");
        setData(null);
      } else setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 5000);
    const visible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const unauthorized = () => {
      setAuthentication("required");
      setData(null);
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("roost:unauthorized", unauthorized);
    try {
      const saved = localStorage.getItem("roost.activeRoom");
      if (saved) setRoomId(saved);
      const active = localStorage.getItem("roost.activeView");
      if (
        active &&
        [
          "chat",
          "tasks",
          "memory",
          "files",
          "calendar",
          "settings",
          "evaluations",
        ].includes(active)
      )
        setView(active as View);
    } catch {}
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("roost:unauthorized", unauthorized);
    };
  }, [refresh]);
  const rooms = data?.rooms.filter((r) => !r.archived) || [];
  const room = rooms.find((r) => r.id === roomId) || rooms[0];
  const currentTasks =
    data?.tasks.filter(
      (t) => activeStatuses.includes(t.status) && !t.evaluation,
    ) || [];
  const pendingApprovals =
    data?.approvals.filter((a) => a.status === "pending") || [];
  function navigate(next: View) {
    setView(next);
    setSidebar(false);
    try {
      localStorage.setItem("roost.activeView", next);
    } catch {}
  }
  function selectRoom(id: string) {
    setRoomId(id);
    navigate("chat");
    try {
      localStorage.setItem("roost.activeRoom", id);
    } catch {}
  }
  function showNewRoom() {
    setRoomName("");
    setRoomMembers(
      data?.agents.filter((a) => a.enabled).map((a) => a.id) || [],
    );
    setFormError("");
    setNewRoom(true);
    setSidebar(false);
  }
  async function createRoom() {
    setBusy(true);
    setFormError("");
    try {
      const result = await api<Room>("/api/rooms", {
        method: "POST",
        body: { name: roomName.trim() || "New chat", agentIds: roomMembers },
      });
      await refresh();
      selectRoom(result.id);
      setNewRoom(false);
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function updateRoom(archive = false) {
    if (!editingRoom) return;
    setBusy(true);
    setFormError("");
    try {
      await api(`/api/rooms/${encodeURIComponent(editingRoom.id)}`, {
        method: "PATCH",
        body: archive ? { archived: true } : { name: roomName },
      });
      setEditingRoom(null);
      await refresh();
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function logout() {
    try {
      await api("/api/auth", { method: "DELETE" });
      setData(null);
      setAuthentication("required");
      setSidebar(false);
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  if (authentication === "required") return <Login onLogin={refresh} />;
  if (!data)
    return (
      <main className="loading-page">
        <span className="brand-mark">
          <Leaf size={31} />
        </span>
        <h1>Roost</h1>
        {error ? (
          <>
            <InlineError error={error} />
            <button className="button secondary" onClick={() => void refresh()}>
              <RefreshCw size={16} />
              Reconnect
            </button>
          </>
        ) : (
          <Spinner label="Opening your workspace" />
        )}
      </main>
    );
  return (
    <div className="app-shell">
      {sidebar && (
        <button
          className="sidebar-backdrop"
          aria-label="Close navigation"
          onClick={() => setSidebar(false)}
        />
      )}
      <aside className={`sidebar ${sidebar ? "open" : ""}`}>
        <div className="sidebar-top">
          <button className="brand" onClick={() => navigate("chat")}>
            <span className="brand-mark">
              <Leaf size={25} />
            </span>
            <span>
              Roost<small>Personal workspace</small>
            </span>
          </button>
          <button
            className="icon-button mobile-only"
            onClick={() => setSidebar(false)}
            aria-label="Close navigation"
          >
            <X size={20} />
          </button>
        </div>
        <button className="new-room-button" onClick={showNewRoom}>
          <Plus size={18} />
          New chat
        </button>
        <nav aria-label="Main navigation">
          {navigation.map(([key, label, Icon]) => (
            <button
              className={`nav-item ${view === key ? "active" : ""}`}
              key={key}
              onClick={() => navigate(key)}
            >
              <Icon size={18} />
              <span>{label}</span>
              {key === "tasks" && currentTasks.length > 0 ? (
                <span className="nav-count">{currentTasks.length}</span>
              ) : null}
            </button>
          ))}
        </nav>
        <div className="sidebar-section-heading">
          <span>My chats</span>
          <span>{rooms.length}</span>
        </div>
        <div className="room-list">
          {rooms.length ? (
            rooms.map((item) => (
              <div
                className={`room-item ${view === "chat" && room?.id === item.id ? "active" : ""}`}
                key={item.id}
              >
                <button
                  className="room-select"
                  onClick={() => selectRoom(item.id)}
                >
                  <MessageSquare size={15} />
                  <span>{item.name}</span>
                  {pendingApprovals.some((a) => a.roomId === item.id) && (
                    <span className="unread-dot" />
                  )}
                </button>
                <button
                  className="icon-button room-edit"
                  aria-label={`Manage chat ${item.name}`}
                  onClick={() => {
                    setEditingRoom(item);
                    setRoomName(item.name);
                    setFormError("");
                  }}
                >
                  <MoreHorizontal size={16} />
                </button>
              </div>
            ))
          ) : (
            <p className="sidebar-empty">Create a chat and invite agents to join.</p>
          )}
        </div>
        <div className="sidebar-agent-section">
          <div className="sidebar-section-heading">
            <span>My agents</span>
            <button
              className="icon-button"
              onClick={() => setAgentDialog("manage")}
              aria-label="Manage agents"
            >
              <Settings2 size={14} />
            </button>
          </div>
          {data.agents.slice(0, 5).map((agent) => (
            <button
              className="sidebar-agent"
              key={agent.id}
              onClick={() => setAgentDialog("manage")}
            >
              <Avatar agent={agent} small />
              <span>
                {agent.name}
                <small>{agent.role}</small>
              </span>
              <span className={`health-dot ${agent.enabled ? "on" : ""}`} />
            </button>
          ))}
        </div>
        <footer className="sidebar-footer">
          <div className="usage-summary">
            <span>Completed workspace tasks</span>
            <strong>{data.metrics.completedTasks}</strong>
            {typeof data.metrics.manualMinutesSaved === "number" && (
              <small>
                Estimated time saved {Math.round(data.metrics.manualMinutesSaved)} min
              </small>
            )}
          </div>
          <div className="sidebar-bottom-row">
            <button
              className={`nav-item ${view === "settings" ? "active" : ""}`}
              onClick={() => navigate("settings")}
            >
              <Settings2 size={18} />
              <span>Settings</span>
            </button>
            <button
              className="icon-button"
              onClick={() => setHelp(true)}
              aria-label="Help"
            >
              <CircleHelp size={18} />
            </button>
            <button
              className="icon-button"
              onClick={() => void logout()}
              aria-label="Sign out"
            >
              <LogOut size={17} />
            </button>
          </div>
        </footer>
      </aside>
      <div className="main-shell">
        <header className="mobile-header">
          <button
            className="icon-button"
            onClick={() => setSidebar(true)}
            aria-label="Open navigation"
          >
            <Menu size={22} />
          </button>
          <button className="brand" onClick={() => navigate("chat")}>
            <Leaf size={21} />
            <span>Roost</span>
          </button>
          <button
            className="icon-button"
            onClick={showNewRoom}
            aria-label="New chat"
          >
            <Plus size={21} />
          </button>
        </header>
        {error && (
          <div className="global-banner" role="status">
            <span>{error}</span>
            <button onClick={() => void refresh()}>Reconnect</button>
          </div>
        )}
        <main className={`main-content view-${view}`}>
          {view === "chat" && (
            <ChatView
              room={room}
              agents={data.agents}
              tasks={data.tasks}
              approvals={data.approvals}
              onChange={() => void refresh()}
              onInvite={() => setAgentDialog("invite")}
              onCreateRoom={showNewRoom}
            />
          )}
          {view === "tasks" && (
            <TasksView
              tasks={data.tasks}
              agents={data.agents}
              approvals={data.approvals}
              onChange={() => void refresh()}
            />
          )}
          {view === "memory" && (
            <MemoryView agents={data.agents} onChange={() => void refresh()} />
          )}
          {view === "files" && <FilesView agents={data.agents} />}
          {view === "calendar" && (
            <CalendarView
              items={data.calendar}
              rooms={rooms}
              agents={data.agents}
              onChange={() => void refresh()}
            />
          )}
          {view === "settings" && (
            <SettingsView
              settings={data.settings}
              health={data.health}
              agents={data.agents}
              onChange={() => void refresh()}
            />
          )}
          {view === "evaluations" && (
            <EvaluationsView
              evaluations={data.evaluations}
              onChange={() => void refresh()}
            />
          )}
        </main>
      </div>
      {agentDialog && (
        <AgentDialog
          agents={data.agents}
          room={agentDialog === "invite" ? room : undefined}
          onClose={() => setAgentDialog(null)}
          onChange={() => void refresh()}
        />
      )}
      {newRoom && (
        <Modal
          title="New chat"
          onClose={() => {
            if (!busy) setNewRoom(false);
          }}
        >
          <div className="form-stack">
            <label className="field-label">
              Chat name
              <input
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
                placeholder="For example, my weekly projects"
                maxLength={100}
              />
            </label>
            <fieldset className="member-fieldset">
              <legend>Invite agents</legend>
              {data.agents
                .filter((a) => a.enabled)
                .map((a) => (
                  <label className="member-choice" key={a.id}>
                    <input
                      type="checkbox"
                      checked={roomMembers.includes(a.id)}
                      onChange={(e) =>
                        setRoomMembers((old) =>
                          e.target.checked
                            ? [...old, a.id]
                            : old.filter((id) => id !== a.id),
                        )
                      }
                    />
                    <Avatar agent={a} small />
                    <span>
                      {a.name}
                      <small>{a.role}</small>
                    </span>
                  </label>
                ))}
            </fieldset>
            <InlineError error={formError} />
            <button
              className="button primary"
              disabled={busy || roomMembers.length === 0}
              onClick={createRoom}
            >
              {busy ? (
                <Loader2 className="spin" size={16} />
              ) : (
                <Plus size={16} />
              )}
              Create chat
            </button>
          </div>
        </Modal>
      )}
      {editingRoom && (
        <Modal
          title="Manage chat"
          onClose={() => {
            if (!busy) setEditingRoom(null);
          }}
        >
          <div className="form-stack">
            <label className="field-label">
              Chat name
              <input
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
                maxLength={100}
              />
            </label>
            <InlineError error={formError} />
            <button
              className="button primary"
              disabled={busy || !roomName.trim()}
              onClick={() => updateRoom()}
            >
              Save name
            </button>
            <div className="divider" />
            <p className="muted small">
              Archiving hides this chat from the list. Its history stays on the server.
            </p>
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => updateRoom(true)}
            >
              <Archive size={16} />
              Archive chat
            </button>
          </div>
        </Modal>
      )}
      {help && (
        <Modal title="Getting started with Roost" onClose={() => setHelp(false)}>
          <div className="help-list">
            <div>
              <MessageSquare size={23} />
              <section>
                <h3>Start with a request</h3>
                <p>
                  Create a chat and invite your agents. Mention an agent with @name or describe your goal.
                </p>
              </section>
            </div>
            <div>
              <Bot size={23} />
              <section>
                <h3>Delegate work</h3>
                <p>
                  Agents can hand work to another chat member. The task panel records each handoff and tool action.
                </p>
              </section>
            </div>
            <div>
              <ShieldCheck size={23} />
              <section>
                <h3>Approve actions</h3>
                <p>
                  Review commands, deletions and external writes, then choose whether to approve once, for this chat or until revoked.
                </p>
              </section>
            </div>
            <div>
              <ListChecks size={23} />
              <section>
                <h3>Return later</h3>
                <p>
                  Tasks run on the server. When one needs input, its status explains what to do next.
                </p>
              </section>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
