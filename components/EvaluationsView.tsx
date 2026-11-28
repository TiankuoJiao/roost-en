"use client";
import { useState } from "react";
import {
  CheckCircle2,
  ClipboardCheck,
  FlaskConical,
  Loader2,
  Play,
  XCircle,
} from "lucide-react";
import type { EvaluationResult } from "../lib/types";
import type { DetailedEvaluationResult } from "../lib/evaluation";
import { api, errorMessage, formatTime, rate } from "./api";
import { EmptyState, InlineError } from "./ui";

export default function EvaluationsView({
  evaluations,
  onChange,
}: {
  evaluations: (EvaluationResult & Partial<DetailedEvaluationResult>)[];
  onChange: () => void;
}) {
  const [mode, setMode] = useState<"contract" | "live">("contract");
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sorted = [...evaluations].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const result = sorted.find((e) => e.id === selected) || sorted[0];
  async function run() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await api<
        | EvaluationResult
        | { queued?: boolean; id?: string; taskId?: string; message?: string }
      >("/api/evaluations", {
        method: "POST",
        body: { mode },
        timeout: 180000,
      });
      if ("id" in response && response.id) setSelected(response.id);
      setNotice(
        "message" in response && response.message
          ? response.message
          : "queued" in response && response.queued
            ? "The evaluation is queued. Results will appear here as it runs."
            : "Evaluation request received. Results appear below.",
      );
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="page-content">
      <div className="page-title">
        <div>
          <span className="eyebrow">Quality checks</span>
          <h1>Evaluations</h1>
          <p>Run a fixed set of cases and inspect the evidence for each result.</p>
        </div>
      </div>
      <div className="evaluation-run">
        <FlaskConical size={27} />
        <div>
          <h3>Run an evaluation</h3>
          <p>
            {mode === "contract"
              ? "Check routing, permissions, memory and task recovery rules."
              : "Run 50 baseline cases and 20 practical tasks with the configured model. This uses your provider’s model credits."}
          </p>
        </div>
        <select
          value={mode}
          onChange={(e) => setMode(e.target.value as "contract" | "live")}
          disabled={busy}
          aria-label="Evaluation mode"
        >
          <option value="contract">Engineering checks</option>
          <option value="live">Live model evaluation</option>
        </select>
        <button className="button primary" disabled={busy} onClick={run}>
          {busy ? <Loader2 className="spin" size={16} /> : <Play size={16} />}{" "}
          {busy ? "Running" : "Run evaluation"}
        </button>
      </div>
      <InlineError error={error} />
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {result ? (
        <>
          <div className="toolbar">
            <h2>
              {result.mode === "live" ? "Live model results" : "Engineering results"}
            </h2>
            <select
              value={result.id}
              onChange={(e) => setSelected(e.target.value)}
              aria-label="Choose a run"
            >
              {sorted.map((e) => (
                <option value={e.id} key={e.id}>
                  {formatTime(e.createdAt)} ·{" "}
                  {e.mode === "live" ? "Live model" : "Engineering"} · {e.passed}/
                  {e.total}
                </option>
              ))}
            </select>
          </div>
          {result.status === "running" && (
            <p className="notice" role="status">
              Evaluation in progress. Checked {result.cases.length} / {result.total}{" "}
              cases so far.
            </p>
          )}
          <div className="metric-grid">
            <div className="metric-card">
              <span>Cases passed</span>
              <strong>
                {result.passed}
                <small> / {result.total}</small>
              </strong>
            </div>
            <div className="metric-card">
              <span>
                {result.mode === "contract" ? "Rules passed" : "Task completion"}
              </span>
              <strong>
                {rate(
                  result.mode === "contract"
                    ? result.contractPassRate
                    : result.taskCompletionRate,
                )}
              </strong>
              <small>
                {result.mode === "contract"
                  ? `${result.passed} / ${result.total} cases`
                  : result.samples
                    ? `${result.samples.taskPassed} / ${result.samples.taskEligible} eligible tasks`
                    : "Sample count unavailable"}
              </small>
            </div>
            <div className="metric-card">
              <span>Tool call success</span>
              <strong>
                {result.mode === "contract"
                  ? "N/A"
                  : rate(result.toolSuccessRate)}
              </strong>
              {result.mode === "live" && (
                <small>
                  {result.samples
                    ? `${result.samples.toolSuccesses} / ${result.samples.toolAttempts} calls`
                    : "Sample count unavailable"}
                </small>
              )}
            </div>
            <div className="metric-card">
              <span>Handoff accuracy</span>
              <strong>
                {result.mode === "contract"
                  ? "N/A"
                  : rate(result.handoffAccuracy)}
              </strong>
              {result.mode === "live" && (
                <small>
                  {result.samples
                    ? `${result.samples.handoffCorrect} / ${result.samples.handoffChecks} labelled checks`
                    : "Sample count unavailable"}
                </small>
              )}
            </div>
          </div>
          {result.mode === "live" && result.groups && (
            <div className="metric-grid" aria-label="Results by group">
              {(["baseline", "practical"] as const).map(key => {
                const group = result.groups![key];
                return <div className="metric-card" key={key}>
                  <span>{key === "baseline" ? "Baseline (50)" : "Practical (20)"}</span>
                  <strong>{group.passed}<small> / {group.checked} assessed cases passed</small></strong>
                  <small>Tasks completed {group.taskPassed}/{group.taskEligible} · Tools succeeded {group.toolSuccesses}/{group.toolAttempts} · Correct handoffs {group.handoffCorrect}/{group.handoffChecks}</small>
                </div>;
              })}
            </div>
          )}
          <p className="muted small">
            {result.mode === "contract"
              ? "Engineering checks verify deterministic program behaviour. Live evaluations measure model task completion."
              : "Rates use the tasks, tool calls and handoffs observed in this run. Missing samples are labelled “No data”."}
            {result.definition && <span> {result.definition}</span>}
          </p>
          <div className="evaluation-cases">
            {result.cases.map((item) => (
              <article className="evaluation-case" key={item.id}>
                {item.passed ? (
                  <CheckCircle2 className="success-text" size={19} />
                ) : (
                  <XCircle className="error-text" size={19} />
                )}
                <div>
                  <div>
                    <strong>{item.id}</strong>
                    <span>{item.category}</span>
                  </div>
                  <p>{item.detail}</p>
                  {item.prompt && <details>
                    <summary>Prompts and replies</summary>
                    <p>{item.prompt}</p>
                    {item.answer && <p style={{whiteSpace:"pre-wrap"}}>{item.answer}</p>}
                  </details>}
                  {item.taskId && <small>Task ID {item.taskId}</small>}
                </div>
                <span
                  className={`case-result ${item.passed ? "pass" : "fail"}`}
                >
                  {item.passed ? "Passed" : "Failed"}
                </span>
              </article>
            ))}
          </div>
        </>
      ) : (
        <EmptyState icon={<ClipboardCheck size={30} />} title="No evaluations yet">
          Run an evaluation to see measured results.
        </EmptyState>
      )}
    </div>
  );
}
