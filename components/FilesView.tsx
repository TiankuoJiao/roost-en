"use client";
import { useEffect, useRef, useState } from "react";
import {
  Download,
  File as FileIcon,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  Upload,
} from "lucide-react";
import type { Agent, Artifact } from "../lib/types";
import { API_BASE, api, bytes, errorMessage, formatTime } from "./api";
import { EmptyState, InlineError, Spinner } from "./ui";

interface WorkspaceFile {
  name: string;
  path: string;
  size: number;
  isDirectory: boolean;
}
export default function FilesView({ agents }: { agents: Agent[] }) {
  const [agentId, setAgentId] = useState(agents[0]?.id || "");
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const [path, setPath] = useState("");
  const [notice, setNotice] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!agentId && agents.length) setAgentId(agents[0].id);
  }, [agentId, agents]);
  useEffect(() => {
    if (!agentId) return;
    let active = true;
    setLoading(true);
    api<{ files: WorkspaceFile[]; artifacts: Artifact[] }>(
      `/api/files?${new URLSearchParams({ agentId, path })}`,
    )
      .then((data) => {
        if (active) {
          setFiles(data.files || []);
          setArtifacts(data.artifacts || []);
          setError("");
        }
      })
      .catch((e) => {
        if (active) {
          setFiles([]);
          setArtifacts([]);
          setError(errorMessage(e));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [agentId, path, version]);
  async function upload(file: File) {
    if (file.size > 1_000_000) {
      setError("The upload limit is 1 MB per file. Choose a smaller file and try again.");
      if (input.current) input.current.value = "";
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const form = new FormData();
      form.append("agentId", agentId);
      form.append("path", path);
      form.append("file", file);
      await api("/api/files", { method: "POST", body: form, timeout: 120000 });
      setNotice(`Uploaded ${file.name}. Ask this agent to work on it in chat.`);
      setVersion((v) => v + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }
  function download(filePath: string) {
    return `${API_BASE}/api/files/download?${new URLSearchParams({ agentId, path: filePath })}`;
  }
  return (
    <div className="page-content">
      <div className="page-title">
        <div>
          <span className="eyebrow">Workspaces and outputs</span>
          <h1>Files</h1>
          <p>Each agent has its own workspace. Upload files up to 1 MB each.</p>
        </div>
        <div className="button-row">
          <button
            className="button secondary"
            onClick={() => setVersion((v) => v + 1)}
            disabled={loading}
          >
            <RefreshCw size={16} className={loading ? "spin" : ""} />
            Refresh
          </button>
          <button
            className="button primary"
            disabled={busy || !agentId}
            onClick={() => input.current?.click()}
          >
            {busy ? (
              <Loader2 size={16} className="spin" />
            ) : (
              <Upload size={16} />
            )}
            Upload file
          </button>
          <input
            hidden
            type="file"
            ref={input}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void upload(file);
            }}
          />
        </div>
      </div>
      <div className="toolbar">
        <label className="inline-field">
          Workspace
          <select
            value={agentId}
            onChange={(e) => {
              setAgentId(e.target.value);
              setPath("");
            }}
            aria-label="Choose an agent workspace"
          >
            {agents.map((a) => (
              <option value={a.id} key={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <div className="breadcrumb">
          <button onClick={() => setPath("")}>
            <FolderOpen size={15} />
            Working directory
          </button>
          {path && (
            <>
              <span>/</span>
              <span>{path}</span>
            </>
          )}
        </div>
      </div>
      <InlineError error={error} />
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {loading ? (
        <Spinner label="Loading workspace" />
      ) : files.length ? (
        <div className="file-table">
          <div className="file-table-head">
            <span>Name</span>
            <span>Size</span>
            <span>Actions</span>
          </div>
          {files.map((file) => (
            <div className="file-row" key={file.path}>
              <div className="file-name">
                {file.isDirectory ? (
                  <Folder size={19} />
                ) : (
                  <FileIcon size={19} />
                )}
                <div>
                  {file.isDirectory ? (
                    <button
                      className="text-button"
                      onClick={() => setPath(file.path)}
                    >
                      {file.name}
                    </button>
                  ) : (
                    <span>{file.name}</span>
                  )}
                  <small>{file.path}</small>
                </div>
              </div>
              <span className="muted small">
                {file.isDirectory ? "Folder" : bytes(file.size)}
              </span>
              {!file.isDirectory ? (
                <a
                  className="icon-button"
                  href={download(file.path)}
                  download
                  aria-label={`Download ${file.name}`}
                >
                  <Download size={16} />
                </a>
              ) : (
                <span />
              )}
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          icon={<FolderOpen size={30} />}
          title={error ? "Workspace unavailable" : "No files yet"}
        >
          {error
            ? "Refresh when the connection is restored."
            : "Upload a file or ask the agent to create one in a task."}
        </EmptyState>
      )}
      {artifacts.length > 0 && (
        <section className="artifact-section">
          <div className="section-heading">
            <h2>Task outputs</h2>
            <span className="muted small">{artifacts.length} {artifacts.length === 1 ? "file" : "files"}</span>
          </div>
          <div className="artifact-grid">
            {artifacts.map((a) => (
              <a
                key={a.id}
                className="artifact-card"
                href={download(a.path)}
                download
              >
                <FileIcon size={23} />
                <div>
                  <strong>{a.name}</strong>
                  <small>
                    {bytes(a.size)} · {formatTime(a.createdAt)}
                  </small>
                </div>
                <Download size={17} />
              </a>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
