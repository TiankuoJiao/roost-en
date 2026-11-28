"use client";
import { useEffect, useState } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  FileCheck2,
  ListChecks,
  Loader2,
  RotateCw,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import type {
  Agent,
  Approval,
  PermissionScope,
  Task,
  Trace,
} from "../lib/types";
import { api, errorMessage, formatTime } from "./api";
import {
  activeStatuses,
  Avatar,
  EmptyState,
  InlineError,
  Modal,
  Spinner,
  StatusBadge,
} from "./ui";

export function ApprovalCard({
  approval,
  agent,
  onChange,
}: {
  approval: Approval;
  agent?: Agent;
  onChange: () => void;
}) {
  const [scope, setScope] = useState<PermissionScope>("once");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function decide(decision: "approve" | "deny") {
    setBusy(true);
    setError("");
    try {
      await api(`/api/approvals/${encodeURIComponent(approval.id)}`, {
        method: "POST",
        body: { decision, scope },
      });
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="approval-card">
      <div className="approval-heading">
        <span className="approval-icon">
          <ShieldCheck size={20} />
        </span>
        <div>
          <strong>Approval required</strong>
          <small>
            {agent?.name || "Agent"} · {approval.action.name}
          </small>
        </div>
      </div>
      <p>{approval.reason}</p>
      <details open>
        <summary>
          View action details <ChevronDown size={13} />
        </summary>
        <pre>{JSON.stringify(approval.action.args, null, 2)}</pre>
      </details>
      <label className="field-label" htmlFor={`scope-${approval.id}`}>
        Permission scope
      </label>
      <select
        id={`scope-${approval.id}`}
        value={scope}
        onChange={(e) => setScope(e.target.value as PermissionScope)}
        disabled={busy}
      >
        <option value="once">Allow once</option>
        <option value="session">Allow in this chat</option>
        <option value="permanent">Allow until revoked</option>
      </select>
      <p className="muted small">
        {scope === "once"
          ? "Allow only this action."
          : scope === "session"
            ? "Allow this agent to use the same tool and arguments in this chat."
            : "Allow this agent to reuse the same tool and arguments. You can revoke this in Settings."}
      </p>
      <InlineError error={error} />
      <div className="approval-actions">
        <button
          className="button secondary"
          disabled={busy}
          onClick={() => decide("deny")}
        >
          <X size={15} />
          Deny
        </button>
        <button
          className="button primary"
          disabled={busy}
          onClick={() => decide("approve")}
        >
          {busy ? <Loader2 className="spin" size={15} /> : <Check size={15} />}
          Approve
        </button>
      </div>
    </article>
  );
}

export function TaskDetail({
  task,
  agents,
  approvals,
  onChange,
  compact = false,
}: {
  task: Task;
  agents: Agent[];
  approvals: Approval[];
  onChange: () => void;
  compact?: boolean;
}) {
  const [detail, setDetail] = useState<{ task: Task; events: Trace[] } | null>(
    null,
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reconcile, setReconcile] = useState(false);
  const [result, setResult] = useState("");
  const [performed, setPerformed] = useState("yes");
  const [manualMinutes, setManualMinutes] = useState(
    task.manualMinutes === undefined ? "" : String(task.manualMinutes),
  );
  const [feedbackSaved, setFeedbackSaved] = useState(false);
  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const data = await api<{ task: Task; events: Trace[] }>(
          `/api/tasks/${encodeURIComponent(task.id)}`,
        );
        if (current) {
          setDetail(data);
          setError("");
        }
      } catch (e) {
        if (current) setError(errorMessage(e));
      }
    };
    setDetail(null);
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [task.id, task.status]);
  const current = detail?.task || task;
  const events = detail?.events || [];
  const agent = agents.find((a) => a.id === current.stack.at(-1)?.agentId);
  async function action(action: "cancel" | "retry" | "reconcile") {
    setBusy(true);
    setError("");
    try {
      await api(`/api/tasks/${encodeURIComponent(task.id)}`, {
        method: "POST",
        body: {
          action,
          ...(action === "reconcile"
            ? { result: { ok: performed === "yes", output: result } }
            : {}),
        },
      });
      setReconcile(false);
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function saveFeedback() {
    if (!manualMinutes.trim()) return;
    const minutes = Number(manualMinutes);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 10080) {
      setError("Enter a number of minutes from 0 to 10,080.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api(`/api/tasks/${encodeURIComponent(task.id)}`, {
        method: "POST",
        body: { action: "feedback", manualMinutes: minutes },
      });
      setFeedbackSaved(true);
      onChange();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={`task-detail ${compact ? "compact" : ""}`}>
      <div className="section-heading">
        <h3>
          <ListChecks size={18} />
          Task progress
        </h3>
        <StatusBadge status={current.status} />
      </div>
      <p className="task-prompt">{current.prompt}</p>
      <div className="task-meta">
        <span>{formatTime(current.createdAt)}</span>
        <span>
          {current.turns} / {current.maxTurns} turns
        </span>
      </div>
      {agent && (
        <div className="current-agent">
          <Avatar agent={agent} small />
          <span>
            Assigned to <strong>{agent.name}</strong>
          </span>
        </div>
      )}
      {current.wakeAt && (
        <p className="muted small">
          <Clock3 size={14} /> Resumes at {formatTime(current.wakeAt)}
        </p>
      )}
      {approvals
        .filter((a) => a.taskId === current.id && a.status === "pending")
        .map((a) => (
          <ApprovalCard
            key={a.id}
            approval={a}
            agent={agents.find((agent) => agent.id === a.agentId)}
            onChange={onChange}
          />
        ))}
      {current.error && <p className="inline-error">{current.error}</p>}
      {current.result && (
        <div className="task-result">
          <h4>
            <FileCheck2 size={16} />
            Task result
          </h4>
          <div className="prose">{current.result}</div>
        </div>
      )}
      <div className="timeline">
        {!detail && !error ? (
          <Spinner label="Loading steps" />
        ) : events.length ? (
          events.map((event) => (
            <div className={`timeline-item ${event.type}`} key={event.id}>
              <span className="timeline-dot">
                {event.type === "completed" ? (
                  <CheckCircle2 size={15} />
                ) : (
                  <span />
                )}
              </span>
              <div>
                <strong>{event.summary}</strong>
                <small>
                  {agents.find((a) => a.id === event.agentId)?.name ||
                    "Task service"}{" "}
                  · {formatTime(event.createdAt)}
                </small>
                {Object.keys(event.data || {}).length > 0 && (
                  <details>
                    <summary>Step details</summary>
                    <pre>{JSON.stringify(event.data, null, 2)}</pre>
                  </details>
                )}
              </div>
            </div>
          ))
        ) : (
          <p className="muted small">Task steps will appear here.</p>
        )}
      </div>
      <InlineError error={error} />
      {current.status === "completed" && !current.evaluation && (
        <div className="task-feedback">
          <label className="field-label">
            How many minutes would this task take you?
            <span className="muted small">
              Optional. Used to estimate your time savings.
            </span>
            <input
              type="number"
              min="0"
              max="10080"
              step="0.5"
              value={manualMinutes}
              onChange={(event) => {
                setManualMinutes(event.target.value);
                setFeedbackSaved(false);
              }}
              placeholder="Leave blank to skip the estimate"
            />
          </label>
          <button
            className="button secondary small-button"
            disabled={busy || !manualMinutes.trim()}
            onClick={saveFeedback}
          >
            <Check size={14} />
            {feedbackSaved ? "Saved" : "Save time estimate"}
          </button>
        </div>
      )}
      <div className="task-actions">
        {activeStatuses.includes(current.status) && (
          <button
            className="button secondary small-button"
            disabled={busy}
            onClick={() => action("cancel")}
          >
            <Square size={13} />
            Stop remaining steps
          </button>
        )}
        {current.status === "failed" && (
          <button
            className="button secondary small-button"
            disabled={busy}
            onClick={() => action("retry")}
          >
            <RotateCw size={14} />
            Resume task
          </button>
        )}
        {current.status === "uncertain" && (
          <button
            className="button secondary small-button"
            disabled={busy}
            onClick={() => setReconcile(true)}
          >
            <FileCheck2 size={14} />
            Record outcome
          </button>
        )}
      </div>
      {reconcile && (
        <Modal
          title="Check the action outcome"
          onClose={() => {
            if (!busy) setReconcile(false);
          }}
        >
          <p className="muted">
            Check the file or destination service, then record what happened so the task can resume.
          </p>
          <label className="field-label">
            Observed outcome
            <select
              value={performed}
              onChange={(e) => setPerformed(e.target.value)}
            >
              <option value="yes">The action succeeded</option>
              <option value="no">The action did not run</option>
            </select>
          </label>
          <label className="field-label">
            Notes
            <textarea
              rows={4}
              value={result}
              onChange={(e) => setResult(e.target.value)}
              placeholder="For example, I opened the generated report and checked the contents."
            />
          </label>
          <InlineError error={error} />
          <button
            className="button primary"
            disabled={busy || !result.trim()}
            onClick={() => action("reconcile")}
          >
            {busy ? (
              <Loader2 className="spin" size={16} />
            ) : (
              <Check size={16} />
            )}
            Save outcome
          </button>
        </Modal>
      )}
    </section>
  );
}

export function TasksView({
  tasks,
  agents,
  approvals,
  onChange,
}: {
  tasks: Task[];
  agents: Agent[];
  approvals: Approval[];
  onChange: () => void;
}) {
  const [selected, setSelected] = useState("");
  const [filter, setFilter] = useState("all");
  const filtered = [...tasks]
    .filter(
      (t) =>
        filter === "all" ||
        (filter === "active"
          ? activeStatuses.includes(t.status)
          : t.status === filter),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const task = tasks.find((t) => t.id === selected) || filtered[0];
  return (
    <div className="page-content">
      <div className="page-title">
        <div>
          <span className="eyebrow">Activity</span>
          <h1>Tasks</h1>
          <p>Track ongoing work and inspect the steps each agent took.</p>
        </div>
        <select
          aria-label="Filter tasks"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="all">All tasks</option>
          <option value="active">Active</option>
          <option value="completed">Completed</option>
          <option value="uncertain">Needs review</option>
          <option value="failed">Failed</option>
        </select>
      </div>
      {filtered.length ? (
        <div className="task-layout">
          <div className="task-list">
            {filtered.map((t) => (
              <button
                className={`task-list-item ${task?.id === t.id ? "selected" : ""}`}
                key={t.id}
                onClick={() => setSelected(t.id)}
              >
                <div>
                  <StatusBadge status={t.status} />
                  <small>{formatTime(t.createdAt)}</small>
                </div>
                <strong>{t.prompt}</strong>
                {t.evaluation && <span className="muted small">Evaluation tasks</span>}
              </button>
            ))}
          </div>
          {task && (
            <TaskDetail
              key={task.id}
              task={task}
              agents={agents}
              approvals={approvals}
              onChange={onChange}
            />
          )}
        </div>
      ) : (
        <EmptyState icon={<ListChecks size={29} />} title="No tasks in this view">
          Send a request in chat to see its progress and outputs here.
        </EmptyState>
      )}
    </div>
  );
}
