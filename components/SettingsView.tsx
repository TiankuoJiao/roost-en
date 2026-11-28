"use client";
import { useEffect, useState } from "react";
import {
  Check,
  Circle,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Unplug,
  X,
} from "lucide-react";
import type { Agent, Grant, McpConnection } from "../lib/types";
import { api, errorMessage, formatTime } from "./api";
import { EmptyState, InlineError, Modal, Spinner } from "./ui";

export interface PublicSettings {
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
}
export interface Health {
  model: boolean;
  database: string;
  redis: boolean;
  workflow: boolean;
  sandbox: boolean;
  details?: string[];
}
type PublicMcp = Omit<McpConnection, "headers"> & {
  hasHeaders?: boolean;
  headerNames?: string[];
};
export default function SettingsView({
  settings,
  health,
  agents,
  onChange,
}: {
  settings: PublicSettings;
  health: Health;
  agents: Agent[];
  onChange: () => void;
}) {
  const [model, setModel] = useState(settings.model || "");
  const [baseUrl, setBaseUrl] = useState(settings.baseUrl || "");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [grants, setGrants] = useState<Grant[]>([]);
  const [connections, setConnections] = useState<PublicMcp[]>([]);
  const [loading, setLoading] = useState(true);
  const [version, setVersion] = useState(0);
  const [form, setForm] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [headerText, setHeaderText] = useState("");
  const [allowedTools, setAllowedTools] = useState("");
  const [tools, setTools] = useState<{
    id: string;
    items: { name: string; description?: string }[];
  } | null>(null);
  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([api<Grant[]>("/api/grants"), api<PublicMcp[]>("/api/mcp")])
      .then(([g, c]) => {
        if (active) {
          setGrants(g);
          setConnections(c);
        }
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [version]);
  function refresh() {
    setVersion((v) => v + 1);
    onChange();
  }
  async function saveSettings() {
    setBusy("settings");
    setError("");
    setNotice("");
    try {
      await api("/api/settings", {
        method: "PATCH",
        body: {
          model,
          baseUrl,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        },
      });
      setApiKey("");
      setNotice("Model settings saved.");
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }
  async function revoke(grant: Grant) {
    setBusy(grant.id);
    setError("");
    try {
      await api(`/api/grants/${encodeURIComponent(grant.id)}`, {
        method: "DELETE",
      });
      refresh();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy("");
    }
  }
  async function addMcp() {
    setBusy("mcp");
    setError("");
    try {
      let headers: Record<string, string> | undefined;
      if (headerText.trim()) {
        headers = JSON.parse(headerText);
        if (
          !headers ||
          typeof headers !== "object" ||
          Array.isArray(headers) ||
          Object.values(headers).some((v) => typeof v !== "string")
        )
          throw new Error("Enter headers as a JSON object with text keys and values.");
      }
      await api("/api/mcp", {
        method: "POST",
        body: {
          name,
          url,
          headers,
          allowedTools: allowedTools
            .split(/[,，\n]/)
            .map((x) => x.trim())
            .filter(Boolean),
          enabled: true,
        },
      });
      setForm(false);
      setName("");
      setUrl("");
      setHeaderText("");
      setAllowedTools("");
      refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }
  async function changeConnection(
    connection: PublicMcp,
    change: Record<string, unknown>,
  ) {
    setBusy(connection.id);
    setError("");
    try {
      await api(`/api/mcp/${encodeURIComponent(connection.id)}`, {
        method: "PATCH",
        body: change,
      });
      refresh();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy("");
    }
  }
  async function discover(connection: PublicMcp) {
    setBusy(connection.id);
    setError("");
    try {
      const data = await api<
        | { name: string; description?: string }[]
        | { tools: { name: string; description?: string }[] }
      >(`/api/mcp/${encodeURIComponent(connection.id)}/tools`);
      setTools({
        id: connection.id,
        items: Array.isArray(data) ? data : data.tools,
      });
      setAllowedTools(connection.allowedTools.join("\n"));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }
  const healthItems = [
    {
      name: "Model provider",
      ok: health.model,
      detail: health.model ? "Configured" : "Setup required",
    },
    {
      name: "Task storage",
      ok: Boolean(health.database),
      detail: health.database || "Disconnected",
    },
    {
      name: "Event queue",
      ok: health.redis,
      detail: health.redis ? "Connected" : "Disconnected",
    },
    {
      name: "Background workflows",
      ok: health.workflow,
      detail: health.workflow ? "Connected" : "Disconnected",
    },
    {
      name: "Agent workspaces",
      ok: health.sandbox,
      detail: health.sandbox ? "Available" : "Disconnected",
    },
  ];
  return (
    <div className="page-content">
      <div className="page-title">
        <div>
          <span className="eyebrow">Your workspace</span>
          <h1>Settings</h1>
          <p>Configure your model, connect tools and manage saved permissions.</p>
        </div>
      </div>
      <InlineError error={!form && !tools ? error : ""} />
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      <section className="settings-section">
        <div className="section-heading">
          <h2>Service status</h2>
          <button
            className="icon-button"
            onClick={onChange}
            aria-label="Refresh service status"
          >
            <RefreshCw size={17} />
          </button>
        </div>
        <div className="health-grid">
          {healthItems.map((item) => (
            <div key={item.name}>
              <span className={`health-dot ${item.ok ? "on" : ""}`} />
              <div>
                <strong>{item.name}</strong>
                <small>{item.detail}</small>
              </div>
            </div>
          ))}
        </div>
        {health.details?.length ? (
          <div className="health-details">
            {health.details.map((detail, i) => (
              <p key={i}>{detail}</p>
            ))}
          </div>
        ) : null}
      </section>
      <section className="settings-section">
        <div className="section-heading">
          <h2>
            <KeyRound size={19} />
            Model connection
          </h2>
          <span className="muted small">The key is stored on the server</span>
        </div>
        <div className="settings-form">
          <label className="field-label">
            Model name
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="Enter a model supported by your provider"
            />
          </label>
          <label className="field-label">
            Service URL
            <input
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
            />
          </label>
          <label className="field-label full">
            API key
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="new-password"
              placeholder={
                settings.hasApiKey
                  ? "Leave blank to keep the saved key"
                  : "Enter an API key"
              }
            />
          </label>
          <button
            className="button primary"
            disabled={busy === "settings" || !model.trim() || !baseUrl.trim()}
            onClick={saveSettings}
          >
            {busy === "settings" ? (
              <Loader2 className="spin" size={16} />
            ) : (
              <Save size={16} />
            )}
            Save settings
          </button>
        </div>
      </section>
      <section className="settings-section">
        <div className="section-heading">
          <h2>
            <Link2 size={19} />
            MCP connections
          </h2>
          <button
            className="button secondary small-button"
            onClick={() => {
              setError("");
              setForm(true);
            }}
          >
            <Plus size={15} />
            Add connection
          </button>
        </div>
        <p className="muted">
          Connect external tools through MCP. Actions that change or send data require permission.
        </p>
        {loading ? (
          <Spinner />
        ) : connections.length ? (
          <div className="connection-list">
            {connections.map((connection) => (
              <article className="connection-card" key={connection.id}>
                <div>
                  <h3>
                    <span
                      className={`health-dot ${connection.enabled ? "on" : ""}`}
                    />
                    {connection.name}
                  </h3>
                  <p>{connection.url}</p>
                  <small>
                    Permitted tools · {connection.allowedTools.length}
                    {connection.hasHeaders ? " · Credentials saved" : ""}
                  </small>
                </div>
                <div className="button-row">
                  <button
                    className="button secondary small-button"
                    disabled={busy === connection.id}
                    onClick={() => discover(connection)}
                  >
                    Select tools
                  </button>
                  <button
                    className="icon-button"
                    disabled={busy === connection.id}
                    aria-label={connection.enabled ? "Disable connection" : "Enable connection"}
                    onClick={() =>
                      changeConnection(connection, {
                        enabled: !connection.enabled,
                      })
                    }
                  >
                    {connection.enabled ? (
                      <Unplug size={17} />
                    ) : (
                      <Link2 size={17} />
                    )}
                  </button>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <p className="muted small">No external tools connected.</p>
        )}
      </section>
      <section className="settings-section">
        <div className="section-heading">
          <h2>
            <ShieldCheck size={19} />
            Saved permissions
          </h2>
        </div>
        <p className="muted">
          Revoke chat or ongoing permissions here. Each approval shows the exact tool and target.
        </p>
        {loading ? (
          <Spinner />
        ) : grants.filter((g) => !g.revoked).length ? (
          <div className="grant-list">
            {grants
              .filter((g) => !g.revoked)
              .map((grant) => (
                <article className="grant-row" key={grant.id}>
                  <div>
                    <strong>
                      {agents.find((a) => a.id === grant.agentId)?.name ||
                        "Agent"}{" "}
                      · {grant.tool}
                    </strong>
                    <p>{grant.resource}</p>
                    <small>
                      {grant.scope === "once"
                        ? "Once"
                        : grant.scope === "session"
                          ? "This chat"
                          : "Until revoked"}{" "}
                      · {formatTime(grant.createdAt)}
                    </small>
                  </div>
                  <button
                    className="button secondary small-button"
                    disabled={busy === grant.id}
                    onClick={() => revoke(grant)}
                  >
                    <X size={14} />
                    Revoke
                  </button>
                </article>
              ))}
          </div>
        ) : (
          <p className="muted small">No active permissions.</p>
        )}
      </section>
      {form && (
        <Modal
          title="Add MCP connection"
          onClose={() => {
            if (!busy) setForm(false);
          }}
        >
          <div className="form-stack">
            <label className="field-label">
              Connection name
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="For example, team knowledge base"
              />
            </label>
            <label className="field-label">
              Service URL
              <input
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/mcp"
              />
            </label>
            <label className="field-label">
              Request headers as JSON (optional)
              <textarea
                className="code-input"
                rows={3}
                value={headerText}
                onChange={(e) => setHeaderText(e.target.value)}
                placeholder={'{"Authorization":"Bearer …"}'}
                spellCheck={false}
              />
            </label>
            <label className="field-label">
              Permitted tool names (optional)
              <textarea
                rows={3}
                value={allowedTools}
                onChange={(e) => setAllowedTools(e.target.value)}
                placeholder="Enter one per line, or choose tools after saving."
              />
            </label>
            <InlineError error={error} />
            <button
              className="button primary"
              disabled={Boolean(busy) || !name.trim() || !url.trim()}
              onClick={addMcp}
            >
              {busy ? (
                <Loader2 className="spin" size={16} />
              ) : (
                <Plus size={16} />
              )}
              Save connection
            </button>
          </div>
        </Modal>
      )}
      {tools && (
        <Modal
          title="Choose permitted tools"
          onClose={() => {
            if (!busy) setTools(null);
          }}
        >
          <p className="muted">
            Agents can use the selected tools. External tool descriptions do not grant permissions.
          </p>
          <div className="tool-checklist">
            {tools.items.map((tool) => (
              <label key={tool.name}>
                <input
                  type="checkbox"
                  checked={allowedTools.split("\n").includes(tool.name)}
                  onChange={(e) => {
                    const selected = new Set(
                      allowedTools.split("\n").filter(Boolean),
                    );
                    if (e.target.checked) selected.add(tool.name);
                    else selected.delete(tool.name);
                    setAllowedTools([...selected].join("\n"));
                  }}
                />
                <span>
                  <strong>{tool.name}</strong>
                  <small>{tool.description}</small>
                </span>
              </label>
            ))}
          </div>
          <InlineError error={error} />
          <button
            className="button primary"
            disabled={Boolean(busy)}
            onClick={async () => {
              const connection = connections.find((c) => c.id === tools.id);
              if (connection) {
                const saved = await changeConnection(connection, {
                  allowedTools: allowedTools.split("\n").filter(Boolean),
                });
                if (saved) setTools(null);
              }
            }}
          >
            <Check size={16} />
            Save permitted tools
          </button>
        </Modal>
      )}
    </div>
  );
}
