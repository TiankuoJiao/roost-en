"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  CalendarDays,
  FileText,
  ListChecks,
  Loader2,
  MessageSquare,
  Plus,
  Search,
  Users,
} from "lucide-react";
import type { Agent, Approval, Message, Room, Task } from "../lib/types";
import {
  api,
  ApiError,
  errorMessage,
  formatTime,
  readPending,
  savePending,
  uid,
  type PendingMessage,
} from "./api";
import {
  activeStatuses,
  Avatar,
  EmptyState,
  InlineError,
  Modal,
  Spinner,
  StatusBadge,
} from "./ui";
import { TaskDetail } from "./TaskPanel";

export default function ChatView({
  room,
  agents,
  tasks,
  approvals,
  onChange,
  onInvite,
  onCreateRoom,
}: {
  room?: Room;
  agents: Agent[];
  tasks: Task[];
  approvals: Approval[];
  onChange: () => void;
  onInvite: () => void;
  onCreateRoom: () => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<PendingMessage | null>(null);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [showMentions, setShowMentions] = useState(false);
  const [selectedTask, setSelectedTask] = useState("");
  const [showProgress, setShowProgress] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const roomRef = useRef(room?.id);
  const sendingRef = useRef(false);
  const bottomRef = useRef(true);
  roomRef.current = room?.id;
  const members = agents.filter((a) => room?.agentIds.includes(a.id));
  const roomTasks = tasks
    .filter((t) => t.roomId === room?.id && !t.evaluation)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const task =
    roomTasks.find((t) => t.id === selectedTask) ||
    roomTasks.find((t) => activeStatuses.includes(t.status)) ||
    roomTasks[0];
  const loadMessages = useCallback(async (roomId: string) => {
    try {
      const result = await api<Message[]>(
        `/api/rooms/${encodeURIComponent(roomId)}/messages`,
      );
      if (roomRef.current === roomId) {
        setMessages(result);
        setConnectionError("");
      }
    } catch (e) {
      if (roomRef.current === roomId) setConnectionError(errorMessage(e));
    } finally {
      if (roomRef.current === roomId) setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!room?.id) {
      setLoading(false);
      return;
    }
    const roomId = room.id;
    const saved = readPending(roomId);
    setPending(saved);
    setDraft(saved?.content || "");
    setMessages([]);
    setLoading(true);
    setError("");
    setConnectionError("");
    setSelectedTask("");
    setShowProgress(false);
    bottomRef.current = true;
    setAtBottom(true);
    void loadMessages(roomId);
    const timer = setInterval(() => void loadMessages(roomId), 3000);
    return () => clearInterval(timer);
  }, [room?.id, loadMessages]);
  useEffect(() => {
    if (!room || !pending) return;
    const accepted = tasks.some(
      (t) => t.roomId === room.id && t.requestId === pending.requestId,
    );
    if (accepted) {
      try {
        savePending(room.id, null);
      } catch {}
      setPending(null);
      setDraft("");
      setError("");
      void loadMessages(room.id);
    }
  }, [tasks, pending, room, loadMessages]);
  const lastMessage = messages.at(-1);
  useEffect(() => {
    if (bottomRef.current)
      scroll.current?.scrollTo({
        top: scroll.current.scrollHeight,
        behavior: "smooth",
      });
  }, [lastMessage?.id, lastMessage?.content]);
  async function send(retry = false) {
    if (!room || sendingRef.current) return;
    const content = (retry ? pending?.content : draft)?.trim();
    if (!content) return;
    const roomId = room.id;
    const request = pending || { requestId: uid(), content };
    setError("");
    try {
      savePending(roomId, request);
    } catch {
      setError(
        "Your browser could not save this request. Allow site storage and try again so the task can be recovered safely.",
      );
      return;
    }
    setPending(request);
    setSending(true);
    sendingRef.current = true;
    bottomRef.current = true;
    setAtBottom(true);
    try {
      await api(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
        method: "POST",
        body: request,
      });
      savePending(roomId, null);
      if (roomRef.current === roomId) {
        setDraft("");
        setPending(null);
        setShowMentions(false);
        await loadMessages(roomId);
      }
      onChange();
    } catch (e) {
      if (roomRef.current === roomId) {
        setError(errorMessage(e));
        if (e instanceof ApiError && [400, 403, 404, 422].includes(e.status)) {
          savePending(roomId, null);
          setPending(null);
        }
      }
    } finally {
      setSending(false);
      sendingRef.current = false;
    }
  }
  function mention(agent: Agent) {
    setDraft(
      (value) =>
        `${value}${value && !/\s$/.test(value) ? " " : ""}@${agent.name} `,
    );
    setShowMentions(false);
    input.current?.focus();
  }
  function scrollBottom() {
    bottomRef.current = true;
    setAtBottom(true);
    scroll.current?.scrollTo({
      top: scroll.current.scrollHeight,
      behavior: "smooth",
    });
  }
  if (!room)
    return (
      <div className="chat-no-room">
        <EmptyState
          icon={<MessageSquare size={34} />}
          title="Start a chat with your agents"
          action={
            <button className="button primary" onClick={onCreateRoom}>
              <Plus size={16} />
              New chat
            </button>
          }
        >
          Ask for help with research, files or your calendar.
        </EmptyState>
      </div>
    );
  return (
    <div className={`chat-layout ${task ? "has-task" : ""}`}>
      <section className="chat-main">
        <header className="chat-header">
          <div>
            <h1>{room.name}</h1>
            <p>
              <span className="health-dot on" />
              Agents in this chat · {members.filter((a) => a.enabled).length}
            </p>
          </div>
          <div className="button-row">
            <button
              className="button secondary small-button"
              onClick={onInvite}
            >
              <Users size={16} />
              <span>Chat members</span>
            </button>
            {task && (
              <button
                className="button secondary small-button progress-toggle"
                onClick={() => setShowProgress(true)}
              >
                <ListChecks size={16} />
                <span>Task progress</span>
              </button>
            )}
          </div>
        </header>
        <div className="member-strip">
          {members.map((agent) => (
            <button
              key={agent.id}
              disabled={Boolean(pending) || !agent.enabled}
              onClick={() => mention(agent)}
              title={`@${agent.name}`}
            >
              <Avatar agent={agent} small />
              <span>
                <strong>{agent.name}</strong>
                <small>{agent.role}</small>
              </span>
            </button>
          ))}
          <button
            className="add-member"
            onClick={onInvite}
            aria-label="Add chat members"
          >
            <Plus size={18} />
          </button>
        </div>
        {connectionError && (
          <div className="connection-banner" role="status">
            {connectionError}
            <button onClick={() => void loadMessages(room.id)}>Reconnect</button>
          </div>
        )}
        <div
          className="message-scroll"
          ref={scroll}
          onScroll={() => {
            const node = scroll.current;
            if (node) {
              const near =
                node.scrollHeight - node.scrollTop - node.clientHeight < 100;
              bottomRef.current = near;
              setAtBottom(near);
            }
          }}
        >
          {loading ? (
            <Spinner label="Loading chat" />
          ) : messages.length ? (
            <div className="messages">
              {messages.map((message) => {
                const agent = agents.find((a) => a.id === message.agentId);
                const related = tasks.find((t) => t.id === message.taskId);
                return (
                  <article
                    className={`message ${message.role}`}
                    key={message.id}
                  >
                    {message.role !== "user" && <Avatar agent={agent} />}
                    <div className="message-content">
                      <div className="message-meta">
                        <strong>
                          {message.role === "user"
                            ? "You"
                            : agent?.name ||
                              (message.role === "system" ? "Task service" : "Agent")}
                        </strong>
                        <time dateTime={message.createdAt}>
                          {formatTime(message.createdAt)}
                        </time>
                      </div>
                      <div className="message-bubble prose">
                        {message.content}
                      </div>
                      {message.role === "user" && related && (
                        <button
                          className="message-task"
                          onClick={() => {
                            setSelectedTask(related.id);
                            setShowProgress(true);
                          }}
                        >
                          <StatusBadge status={related.status} />
                          <span>View progress</span>
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="chat-welcome">
              <span className="welcome-mark">
                <span />
              </span>
              <span className="eyebrow">Your agents</span>
              <h2>What would you like to work on?</h2>
              <p>Describe your goal. Your agents can divide the work and share progress and results here.</p>
              <div className="starter-grid">
                {[
                  {
                    icon: Search,
                    title: "Research a topic",
                    text: "Research how heat pumps work and cite two reliable sources.",
                  },
                  {
                    icon: FileText,
                    title: "Organise files",
                    text: "Review the files in my workspace and summarise their main points.",
                  },
                  {
                    icon: CalendarDays,
                    title: "Plan the week",
                    text: "Help me organise my tasks for the coming week.",
                  },
                ].map((starter) => (
                  <button
                    key={starter.title}
                    onClick={() => {
                      setDraft(starter.text);
                      input.current?.focus();
                    }}
                  >
                    <starter.icon size={20} />
                    <span>{starter.title}</span>
                    <Plus size={15} />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        {!atBottom && (
          <button
            className="scroll-bottom"
            aria-label="Jump to the latest message"
            onClick={scrollBottom}
          >
            <ArrowDown size={17} />
            Latest messages
          </button>
        )}
        <div className="composer-area">
          {task && activeStatuses.includes(task.status) && (
            <button
              className="active-task-strip"
              onClick={() => {
                setSelectedTask(task.id);
                setShowProgress(true);
              }}
            >
              <StatusBadge status={task.status} />
              <span>
                Assigned to {agents.find((a) => a.id === task.stack.at(-1)?.agentId)?.name || "agent"}
              </span>
              <ListChecks size={15} />
            </button>
          )}
          {pending && !sending && (
            <div className="pending-banner">
              <span>Your last request was saved. Retrying uses the same task ID.</span>
              <button onClick={() => void send(true)}>Check again</button>
            </div>
          )}
          <InlineError error={error} />
          <div className="composer">
            <textarea
              ref={input}
              value={draft}
              readOnly={Boolean(pending)}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void send(Boolean(pending));
                }
              }}
              rows={3}
              placeholder="Describe a task or mention an agent with @…"
              aria-label="Message your agents"
            />
            <div className="composer-tools">
              <div className="mention-container">
                <button
                  className={`icon-button ${showMentions ? "selected" : ""}`}
                  onClick={() => setShowMentions(!showMentions)}
                  aria-label="Choose an agent"
                  aria-expanded={showMentions}
                  disabled={Boolean(pending)}
                >
                  <AtSign size={19} />
                </button>
                <span className="muted small desktop-only">Mention an agent</span>
                {showMentions && (
                  <div className="mention-menu">
                    {members
                      .filter((a) => a.enabled)
                      .map((a) => (
                        <button key={a.id} onClick={() => mention(a)}>
                          <Avatar agent={a} small />
                          <span>
                            {a.name}
                            <small>{a.role}</small>
                          </span>
                        </button>
                      ))}
                  </div>
                )}
              </div>
              <button
                className="send-button"
                aria-label={pending ? "Retry send" : "Send message"}
                disabled={
                  sending || !draft.trim() || !members.some((a) => a.enabled)
                }
                onClick={() => void send(Boolean(pending))}
              >
                {sending ? (
                  <Loader2 className="spin" size={21} />
                ) : (
                  <ArrowUp size={22} />
                )}
              </button>
            </div>
          </div>
          <div className="composer-footer">
            <span>You can close this page and return to the task later.</span>
            <span className="desktop-only">
              Enter to send · Shift + Enter for a new line
            </span>
          </div>
        </div>
      </section>
      {task && (
        <aside className="chat-task-panel">
          <TaskDetail
            key={task.id}
            task={task}
            agents={agents}
            approvals={approvals}
            onChange={onChange}
            compact
          />
        </aside>
      )}
      {showProgress && task && (
        <Modal title="Task progress" onClose={() => setShowProgress(false)} wide>
          <TaskDetail
            task={task}
            agents={agents}
            approvals={approvals}
            onChange={onChange}
          />
        </Modal>
      )}
    </div>
  );
}
