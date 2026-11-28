"use client";
import { useState } from "react";
import { Check, Loader2, Plus, Settings2, Users } from "lucide-react";
import type { Agent, Room } from "../lib/types";
import { api, errorMessage } from "./api";
import { Avatar, InlineError, Modal } from "./ui";

const toolOptions = [
  ["file.list", "List files"],
  ["file.read", "Read files"],
  ["file.write", "Write files"],
  ["file.delete", "Delete files"],
  ["shell.exec", "Run commands"],
  ["browser.open", "Open web pages"],
  ["browser.snapshot", "Read web pages"],
  ["browser.click", "Click on a page"],
  ["browser.type", "Type on a page"],
  ["browser.screenshot", "Capture a screenshot"],
  ["memory.search", "Search memories"],
  ["memory.save", "Save memories"],
  ["calendar.list", "Read calendar"],
  ["calendar.create", "Schedule tasks"],
  ["skill.run", "Run skills"],
];
export default function AgentDialog({
  agents,
  room,
  onClose,
  onChange,
}: {
  agents: Agent[];
  room?: Room;
  onClose: () => void;
  onChange: () => void;
}) {
  const [members, setMembers] = useState(room?.agentIds || []);
  const [editing, setEditing] = useState<Agent | "new" | null>(null);
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [instructions, setInstructions] = useState("");
  const [color, setColor] = useState("sage");
  const [tools, setTools] = useState(toolOptions.map((t) => t[0]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function edit(agent: Agent | "new") {
    setEditing(agent);
    setName(agent === "new" ? "" : agent.name);
    setRole(agent === "new" ? "" : agent.role);
    setInstructions(agent === "new" ? "" : agent.instructions);
    setColor(agent === "new" ? "sage" : agent.color);
    setTools(agent === "new" ? toolOptions.map((t) => t[0]) : agent.tools);
    setError("");
  }
  async function saveAgent() {
    setBusy(true);
    setError("");
    try {
      const value = { name, role, instructions, color, tools };
      await api(
        editing === "new"
          ? "/api/agents"
          : `/api/agents/${encodeURIComponent((editing as Agent).id)}`,
        { method: editing === "new" ? "POST" : "PATCH", body: value },
      );
      setEditing(null);
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function saveMembers() {
    if (!room) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/rooms/${encodeURIComponent(room.id)}`, {
        method: "PATCH",
        body: { agentIds: members },
      });
      onChange();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function toggleAgent(agent: Agent) {
    setBusy(true);
    setError("");
    try {
      await api(`/api/agents/${encodeURIComponent(agent.id)}`, {
        method: "PATCH",
        body: { enabled: !agent.enabled },
      });
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        editing
          ? editing === "new"
            ? "Create agent"
            : `Edit ${editing.name}`
          : room
            ? "Chat members"
            : "Manage agents"
      }
      onClose={() => {
        if (!busy) onClose();
      }}
      wide
    >
      {editing ? (
        <div className="form-stack">
          <div className="form-columns">
            <label className="field-label">
              Name
              <input
                maxLength={40}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Mention this agent with @name"
              />
            </label>
            <label className="field-label">
              Role
              <input
                maxLength={100}
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="For example, research and source verification"
              />
            </label>
          </div>
          <label className="field-label">
            Instructions
            <textarea
              rows={5}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Describe what the agent should do, how to deliver its work and which preferences to follow."
            />
          </label>
          <label className="field-label">
            Avatar colour
            <select value={color} onChange={(e) => setColor(e.target.value)}>
              <option value="sage">Sage</option>
              <option value="lavender">Lavender</option>
              <option value="apricot">Apricot</option>
              <option value="blue">Sky blue</option>
              <option value="rose">Rose</option>
            </select>
          </label>
          <fieldset className="tools-fieldset">
            <legend>Available tools</legend>
            <div className="tool-options">
              {toolOptions.map(([id, label]) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={tools.includes(id)}
                    onChange={(e) =>
                      setTools((old) =>
                        e.target.checked
                          ? [...old, id]
                          : old.filter((x) => x !== id),
                      )
                    }
                  />
                  {label}
                </label>
              ))}
            </div>
            <p className="muted small">
              Commands, deletions and external writes still require permission.
            </p>
          </fieldset>
          <InlineError error={error} />
          <div className="form-actions">
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => setEditing(null)}
            >
              Back
            </button>
            <button
              className="button primary"
              disabled={
                busy || !name.trim() || !role.trim() || !instructions.trim()
              }
              onClick={saveAgent}
            >
              {busy ? (
                <Loader2 className="spin" size={16} />
              ) : (
                <Check size={16} />
              )}
              Save agent
            </button>
          </div>
        </div>
      ) : (
        <>
          <p className="muted">
            {room
              ? "Choose agents to invite. Mention an agent with @name to give it a task."
              : "Give each agent a role and a set of tools. Each has its own workspace."}
          </p>
          <div className="agent-dialog-list">
            {agents.map((agent) => (
              <div className="agent-dialog-row" key={agent.id}>
                {room ? (
                  <input
                    aria-label={`Invite ${agent.name}`}
                    type="checkbox"
                    checked={members.includes(agent.id)}
                    disabled={!agent.enabled || busy}
                    onChange={(e) =>
                      setMembers((old) =>
                        e.target.checked
                          ? [...old, agent.id]
                          : old.filter((id) => id !== agent.id),
                      )
                    }
                  />
                ) : null}
                <Avatar agent={agent} />
                <div className="agent-info">
                  <strong>
                    {agent.name}
                    {!agent.enabled && <small>Disabled</small>}
                  </strong>
                  <span>{agent.role}</span>
                </div>
                <button
                  className="icon-button"
                  aria-label={`Edit ${agent.name}`}
                  onClick={() => edit(agent)}
                  disabled={busy}
                >
                  <Settings2 size={17} />
                </button>
                {!room && (
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => toggleAgent(agent)}
                  >
                    {agent.enabled ? "Disable" : "Enable"}
                  </button>
                )}
              </div>
            ))}
          </div>
          <InlineError error={error} />
          <div className="form-actions">
            <button className="button secondary" onClick={() => edit("new")}>
              <Plus size={16} />
              Create agent
            </button>
            {room && (
              <button
                className="button primary"
                disabled={busy || members.length === 0}
                onClick={saveMembers}
              >
                {busy ? (
                  <Loader2 className="spin" size={16} />
                ) : (
                  <Users size={16} />
                )}
                Save members
              </button>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
