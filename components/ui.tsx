"use client";
import { useEffect, useId, useRef } from "react";
import { Bot, CheckCircle2, Circle, Loader2, X } from "lucide-react";
import type { Agent, TaskStatus } from "../lib/types";

const colors: Record<string, string> = {
  sage: "#e2ecdc",
  green: "#e2ecdc",
  lavender: "#eae5f4",
  purple: "#eae5f4",
  apricot: "#f6e8d2",
  orange: "#f6e8d2",
  blue: "#e2edf2",
  rose: "#f4e5e5",
};
export function Avatar({
  agent,
  small = false,
}: {
  agent?: Agent;
  small?: boolean;
}) {
  const color =
    agent?.color && /^#[0-9a-f]{6}$/i.test(agent.color)
      ? agent.color
      : colors[agent?.color || "sage"] || colors.sage;
  return (
    <span
      className={`avatar ${small ? "small" : ""}`}
      style={{ background: color }}
      aria-hidden="true"
    >
      {agent?.name?.slice(0, 1) || <Bot size={small ? 15 : 19} />}
    </span>
  );
}
export const taskLabels: Record<TaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_approval: "Awaiting approval",
  waiting_time: "Scheduled",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
  uncertain: "Needs review",
};
export const activeStatuses: TaskStatus[] = [
  "queued",
  "running",
  "waiting_approval",
  "waiting_time",
];
export function StatusBadge({ status }: { status: TaskStatus }) {
  return (
    <span className={`status-badge ${status}`}>
      {status === "running" ? (
        <Loader2 size={12} className="spin" />
      ) : status === "completed" ? (
        <CheckCircle2 size={12} />
      ) : (
        <Circle size={10} />
      )}{" "}
      {taskLabels[status] || status}
    </span>
  );
}
export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon">{icon}</span>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}
export function InlineError({ error }: { error: string }) {
  return error ? (
    <p className="inline-error" role="alert">
      {error}
    </p>
  ) : null;
}
export function Spinner({ label = "Loading" }: { label?: string }) {
  return (
    <div className="loading-inline" role="status">
      <Loader2 size={17} className="spin" />
      {label}
    </div>
  );
}
export function Modal({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const label = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current
      ?.querySelector<HTMLElement>("input,textarea,select,button")
      ?.focus();
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== "Tab" || !ref.current) return;
      const nodes = Array.from(
        ref.current.querySelectorAll<HTMLElement>(
          'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex="0"]',
        ),
      );
      const first = nodes[0],
        last = nodes.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", handle);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", handle);
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, []);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className={`modal ${wide ? "wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={label}
      >
        <header>
          <h2 id={label}>{title}</h2>
          <button className="icon-button" aria-label="Close" onClick={onClose}>
            <X size={20} />
          </button>
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
