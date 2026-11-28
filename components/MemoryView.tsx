"use client";
import { useEffect, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Code2,
  History,
  Lightbulb,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import type { Agent, Memory } from "../lib/types";
import type { SkillLearning } from "../lib/skill-contract";
import { api, errorMessage, formatTime } from "./api";
import { EmptyState, InlineError, Modal, Spinner } from "./ui";

const labels = {
  episodic: "Events",
  semantic: "Facts",
  procedural: "Skills",
};
type LearningRecord = Pick<SkillLearning, "id" | "taskId" | "agentId" | "state" | "reason" | "checks" | "skillId" | "createdAt" | "updatedAt"> & {
  sourceTaskTitle?: string;
  skillName?: string;
};
const learningLabels: Record<SkillLearning["state"], string> = {
  queued: "Queued",
  summarizing: "Extracting",
  validating: "Validating",
  published: "Learned",
  skipped: "Skipped",
  rejected: "Validation failed",
  failed: "Learning failed",
};
const parameterLabels = { string: "Text", number: "Number", boolean: "Boolean", array: "List", object: "Object" };

function SkillUsage({ memory }: { memory: Memory }) {
  const skill = memory.skill;
  if (!skill) return null;
  return <div className="skill-usage">
    <span className={`status-badge ${skill.approved ? "completed" : "waiting_approval"}`}>
      {skill.approved && <CheckCircle2 size={12} />}
      {skill.learned
        ? skill.approved ? "Automatically validated" : "Learned skill · disabled"
        : skill.approved ? "Reviewed" : "Awaiting review"}
    </span>
    {skill.learned && <p className="muted small">
      {skill.learned.testCount} checks passed · {formatTime(skill.learned.validatedAt)}
    </p>}
    {(skill.parameters || skill.inputDescription || skill.outputDescription || skill.exampleInput) && <details>
      <summary>Parameters and examples</summary>
      {skill.inputDescription && <p className="muted small">Input · {skill.inputDescription}</p>}
      {skill.parameters && <dl className="skill-parameters">
        {skill.parameters.map((parameter) => <div key={parameter.name}>
          <dt><code>{parameter.name}</code> · {parameterLabels[parameter.type]} · {parameter.required ? "Required" : "Optional"}</dt>
          <dd>{parameter.description}</dd>
        </div>)}
        {skill.parameters.length === 0 && <p className="muted small">No additional parameters.</p>}
      </dl>}
      {skill.outputDescription && <p className="muted small">Output · {skill.outputDescription}</p>}
      {skill.exampleInput && <><p className="muted small">Example input</p><pre>{JSON.stringify(skill.exampleInput, null, 2)}</pre></>}
      {skill.learned && <p className="skill-source muted small">Source task · {skill.learned.sourceTaskIds.join(", ")}</p>}
    </details>}
  </div>;
}

function LearningHistory({ records, agents, loading, error }: { records: LearningRecord[]; agents: Agent[]; loading: boolean; error: string }) {
  return <section className="learning-section" aria-labelledby="learning-heading">
    <div className="learning-heading">
      <div><h2 id="learning-heading">Skill learning</h2><p className="muted small">Roost extracts reusable steps from completed tasks and tests them before publishing a skill.</p></div>
      <span className="muted small">{records.length} {records.length === 1 ? "record" : "records"}</span>
    </div>
    <InlineError error={error} />
    {loading ? <Spinner label="Loading learning records" /> : records.length ? <div className="learning-list">
      {records.map((record) => <article className="learning-item" key={record.id}>
        <div className="learning-item-top">
          <strong>{record.skillName || record.sourceTaskTitle || "Learning run"}</strong>
          <span className={`status-badge ${record.state === "published" ? "completed" : record.state === "failed" || record.state === "rejected" ? "failed" : "queued"}`}>
            {["queued", "summarizing", "validating"].includes(record.state) && <Loader2 size={12} className="spin" />}
            {learningLabels[record.state]}
          </span>
        </div>
        <p className="skill-source muted small">Source task · {record.sourceTaskTitle ? `${record.sourceTaskTitle} · ` : ""}{record.taskId}</p>
        <div className="learning-item-meta muted small">
          <span>{agents.find((agent) => agent.id === record.agentId)?.name || "Agent"}</span>
          <span>{formatTime(record.updatedAt)}</span>
          <span>{record.checks.length ? `${record.checks.filter((check) => check.passed).length} / ${record.checks.length} checks passed` : "No validation results yet"}</span>
        </div>
        {record.reason && <p className="learning-reason">{record.reason}</p>}
        {record.checks.length > 0 && <details>
          <summary>View validation results</summary>
          <ul className="learning-checks">
            {record.checks.map((check, index) => <li key={`${check.name}-${index}`}>
              <span>{check.passed ? "Passed" : "Failed"} · {check.name}</span>
              {check.error && <p>{check.error}</p>}
            </li>)}
          </ul>
        </details>}
      </article>)}
    </div> : !error && <p className="muted small">No learning runs yet. After an eligible task completes, its extraction and validation progress appears here.</p>}
  </section>;
}
export default function MemoryView({
  agents,
  onChange,
}: {
  agents: Agent[];
  onChange: () => void;
}) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [learning, setLearning] = useState<LearningRecord[]>([]);
  const [learningLoading, setLearningLoading] = useState(true);
  const [learningError, setLearningError] = useState("");
  const [kind, setKind] = useState("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const [form, setForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [remove, setRemove] = useState<Memory | null>(null);
  const [review, setReview] = useState<Memory | null>(null);
  const [newKind, setNewKind] = useState<"semantic" | "procedural">("semantic");
  const [content, setContent] = useState("");
  const [agentId, setAgentId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [script, setScript] = useState("");
  const [language, setLanguage] = useState<"python" | "javascript" | "shell">(
    "python",
  );
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let previous: string | undefined;
    async function loadLearning() {
      try {
        const records = await api<LearningRecord[]>("/api/skill-learning");
        if (!active) return;
        setLearning(records);
        setLearningError("");
        const current = JSON.stringify(records.map((record) => [record.id, record.state, record.updatedAt]));
        if (previous !== undefined && previous !== current && records.some((record) => record.state === "published"))
          setVersion((value) => value + 1);
        previous = current;
      } catch (error) {
        if (active) setLearningError(errorMessage(error));
      } finally {
        if (active) {
          setLearningLoading(false);
          timer = setTimeout(loadLearning, 5000);
        }
      }
    }
    void loadLearning();
    return () => { active = false; clearTimeout(timer); };
  }, []);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(
      async () => {
        setLoading(true);
        try {
          const data = await api<Memory[]>(
            `/api/memories?${new URLSearchParams({ q: query, ...(kind === "all" ? {} : { kind }) })}`,
          );
          if (active) {
            setMemories(data);
            setError("");
          }
        } catch (e) {
          if (active) setError(errorMessage(e));
        } finally {
          if (active) setLoading(false);
        }
      },
      query ? 250 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [kind, query, version]);
  function refresh() {
    setVersion((v) => v + 1);
    onChange();
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      await api("/api/memories", {
        method: "POST",
        body:
          newKind === "semantic"
            ? { kind: newKind, content, agentId: agentId || undefined }
            : {
                kind: newKind,
                name,
                description,
                script,
                language,
                agentId: agentId || undefined,
                approved: true,
              },
      });
      setForm(false);
      setContent("");
      setName("");
      setScript("");
      setDescription("");
      refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function consolidate() {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const result = await api<{ merged?: number; archived?: number }>(
        "/api/memories/consolidate",
        { method: "POST" },
      );
      setNotice(
        `Memory review complete${typeof result?.merged === "number" ? `, merged ${result.merged} items` : ""}${typeof result?.archived === "number" ? `, archived ${result.archived} items` : ""}.`,
      );
      refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function deleteMemory() {
    if (!remove) return;
    setBusy(true);
    try {
      await api(`/api/memories/${encodeURIComponent(remove.id)}`, {
        method: "DELETE",
      });
      setRemove(null);
      refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function reviewSkill() {
    if (!review?.skill) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/memories/${encodeURIComponent(review.id)}`, {
        method: "PATCH",
        body: {
          approved: !review.skill.approved,
          expectedUpdatedAt: review.updatedAt,
        },
      });
      setReview(null);
      refresh();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="page-content">
      <div className="page-title">
        <div>
          <span className="eyebrow">Workspace knowledge</span>
          <h1>Memory and skills</h1>
          <p>Browse past events, recall saved facts and reuse skills across tasks.</p>
        </div>
        <div className="button-row">
          <button
            className="button secondary"
            disabled={busy}
            onClick={consolidate}
          >
            <RefreshCw size={16} className={busy ? "spin" : ""} />
            Consolidate memories
          </button>
          <button
            className="button primary"
            onClick={() => {
              setError("");
              setForm(true);
            }}
          >
            <Plus size={16} />
            Add memory
          </button>
        </div>
      </div>
      <div className="toolbar">
        <div className="segmented">
          {[
            ["all", "All"],
            ["episodic", "Events"],
            ["semantic", "Facts"],
            ["procedural", "Skills"],
          ].map(([value, label]) => (
            <button
              key={value}
              className={kind === value ? "selected" : ""}
              onClick={() => setKind(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="search-field">
          <Search size={16} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search memories"
            aria-label="Search memories"
          />
        </label>
      </div>
      <InlineError error={!form && !remove && !review ? error : ""} />
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {(kind === "all" || kind === "procedural") && <LearningHistory records={learning} agents={agents} loading={learningLoading} error={learningError} />}
      {loading ? (
        <Spinner />
      ) : memories.length ? (
        <div className="memory-grid">
          {memories.map((memory) => (
            <article
              className={`memory-card ${memory.archived ? "archived" : ""}`}
              key={memory.id}
            >
              <div className="card-top">
                <span className="kind-label">
                  {memory.kind === "episodic" ? (
                    <History size={16} />
                  ) : memory.kind === "semantic" ? (
                    <Lightbulb size={16} />
                  ) : (
                    <Code2 size={16} />
                  )}{" "}
                  {labels[memory.kind]}
                  {memory.archived ? " · Archived" : ""}
                </span>
                <button
                  className="icon-button"
                  aria-label="Delete this memory"
                  onClick={() => {
                    setError("");
                    setRemove(memory);
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              {memory.skill && <h3>{memory.skill.name}</h3>}
              <p className="prose">{memory.skill?.description || memory.content}</p>
              {memory.skill && <SkillUsage memory={memory} />}
              {memory.skill && (
                <details>
                  <summary>View {memory.skill.language} script</summary>
                  <pre>{memory.skill.script}</pre>
                  <p className="muted small">Permission checks apply each time the skill runs.</p>
                  <button
                    className="button secondary small-button"
                    style={{ marginTop: 10 }}
                    onClick={() => {
                      setError("");
                      setReview(memory);
                    }}
                  >
                    {memory.skill.learned ? "Manage learned skill" : memory.skill.approved ? "Manage reviewed skill" : "Review and enable skill"}
                  </button>
                </details>
              )}
              <footer>
                <span>
                  {agents.find((a) => a.id === memory.agentId)?.name ||
                    "Shared memory"}
                </span>
                <span>{formatTime(memory.createdAt)}</span>
              </footer>
              <div className="memory-meta">
                <span>Sources · {memory.sourceIds.length}</span>
                <span>Uses · {memory.accessCount}</span>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <EmptyState
          icon={<BookOpen size={29} />}
          title={query ? "No matching memories" : "No memories yet"}
        >
          Add a preference or save a script you want an agent to reuse.
        </EmptyState>
      )}
      {form && (
        <Modal
          title="Add memory"
          onClose={() => {
            if (!busy) setForm(false);
          }}
        >
          <div className="form-stack">
            <label className="field-label">
              Type
              <select
                value={newKind}
                onChange={(e) =>
                  setNewKind(e.target.value as "semantic" | "procedural")
                }
              >
                <option value="semantic">Facts</option>
                <option value="procedural">Skills</option>
              </select>
            </label>
            <label className="field-label">
              Available to
              <select
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
              >
                <option value="">All agents</option>
                {agents.map((a) => (
                  <option value={a.id} key={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            {newKind === "semantic" ? (
              <label className="field-label">
                Content
                <textarea
                  rows={5}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder="For example, start reports with the conclusion and include sources."
                />
              </label>
            ) : (
              <>
                <label className="field-label">
                  Skill name
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={100}
                    placeholder="For example, summarise a CSV report"
                  />
                </label>
                <label className="field-label">
                  Purpose
                  <textarea
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  Script language
                  <select
                    value={language}
                    onChange={(e) =>
                      setLanguage(e.target.value as typeof language)
                    }
                  >
                    <option value="python">Python</option>
                    <option value="javascript">JavaScript</option>
                    <option value="shell">Shell</option>
                  </select>
                </label>
                <label className="field-label">
                  Script
                  <textarea
                    className="code-input"
                    rows={9}
                    value={script}
                    onChange={(e) => setScript(e.target.value)}
                    spellCheck={false}
                  />
                </label>
                <p className="muted small">
                  Save after reviewing the script. Commands, file access and external writes still require permission.
                </p>
              </>
            )}
            <InlineError error={error} />
            <button
              className="button primary"
              disabled={
                busy ||
                (newKind === "semantic"
                  ? !content.trim()
                  : !name.trim() || !description.trim() || !script.trim())
              }
              onClick={save}
            >
              {busy ? (
                <Loader2 className="spin" size={16} />
              ) : (
                <Plus size={16} />
              )}
              Save
            </button>
          </div>
        </Modal>
      )}
      {review?.skill && (
        <Modal
          title={`${review.skill.learned ? "Manage skill" : "Review skill"} ${review.skill.name}`}
          onClose={() => {
            if (!busy) setReview(null);
          }}
          wide
        >
          <p className="muted">{review.skill.description}</p>
          <SkillUsage memory={review} />
          <pre>{review.skill.script}</pre>
          <p className="muted small" style={{ marginTop: 15 }}>
            {review.skill.learned
              ? "Enabling this version allows agents to request a run. Permission checks still apply. Edited versions require validation."
              : "Once you approve this version, agents can request a run. Commands still require permission. Edited scripts require a new review."}
          </p>
          <InlineError error={error} />
          <button
            className="button primary"
            disabled={busy}
            onClick={reviewSkill}
          >
            {busy ? (
              <Loader2 className="spin" size={16} />
            ) : (
              <Code2 size={16} />
            )}{" "}
            {review.skill.approved ? "Disable this skill" : review.skill.learned ? "Enable validated version" : "Approve this version"}
          </button>
        </Modal>
      )}
      {remove && (
        <Modal
          title="Delete this memory"
          onClose={() => {
            if (!busy) setRemove(null);
          }}
        >
          <p className="prose">{remove.skill?.name || remove.content}</p>
          <p className="muted">
            Agents will stop retrieving this memory. The original chat remains available.
          </p>
          <InlineError error={error} />
          <button
            className="button danger"
            disabled={busy}
            onClick={deleteMemory}
          >
            <Trash2 size={16} />
            Delete memory
          </button>
        </Modal>
      )}
    </div>
  );
}
