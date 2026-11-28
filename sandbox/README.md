# Agent execution service

The broker in `broker.mjs` is the only Roost service that connects to the Docker daemon. The web application uses an internal service URL and token. Agent containers run without the Docker socket, host directories or model provider credentials.

## Configuration

| Service | Setting |
| --- | --- |
| Web and broker | Share a `ROOST_SANDBOX_TOKEN` of at least 24 characters |
| Web | `ROOST_SANDBOX_URL=http://sandbox-broker:8080` |
| Broker | Docker socket at `/var/run/docker.sock`, persistent volume at `/data`, `ROOST_SANDBOX_IMAGE=roost-en-agent:0.1` |
| Internal Docker network | `roost-en-sandboxes` with `internal: true` |
| Proxy | `http://roost-en-sandbox-broker:8081` on the internal network |

The broker joins the application network and the internal agent network. Ports 8080 and 8081 remain internal. Agents join the internal network on demand. The broker proxy checks protocols, ports and DNS resolution, and blocks private and cloud metadata addresses. Network isolation prevents direct external connections.

Build the images from the repository root:

```sh
docker build -f sandbox/Dockerfile -t roost-en-agent:0.1 .
docker build -f sandbox/Dockerfile.broker -t roost-en-broker:0.1 .
```

Each agent runs as UID 10001 with a separate named volume at `/workspace`, a read-only root filesystem and all Linux capabilities dropped. Defaults are 512 MB of memory, half a CPU and 128 processes. The first tool call starts the container. After 15 idle minutes the processes stop. A later call restarts the same container with its files and browser profile. Pages must be opened again after restart.

The backend can call `POST /lifecycle/stop-owner` with `{ownerId}` and the service token to stop a user’s agent processes. The response includes the stopped count. Evaluations use this internal endpoint after each isolated case. It retains file volumes and containers. Lifecycle operations are serialised with each agent’s tool calls.

## Execution protocol

Both `GET /health` and `POST /execute` require `Authorization: Bearer <token>`. Execution requests contain `{ownerId, agentId, taskId, actionId, name, args}` and return `{ok, output, uncertain?}`. The application verifies approval before dispatch. The broker does not accept permission claims from the agent.

Action IDs bind to an argument digest. The broker flushes its action journal to disk before execution and makes completed receipts available for repeat reads. If a process exits or disconnects before returning the final receipt, the action is marked `uncertain`. The application asks the user to inspect the relevant file or destination before resuming.

File tools operate within `/workspace`, reject traversal and external symlinks, and limit reads and writes to 1 MB. Shell commands require approval and run with timeouts, process-group termination and bounded output.

A Playwright worker manages the browser. Each observation issues temporary element IDs. Clicks and input accept IDs from the current observation only. Changes to the URL, target or text invalidate older IDs. Automated input excludes password fields. Screenshots are saved under `artifacts/`.

The broker has administrative access to Docker. Keep it on the internal network of a trusted deployment. To exercise real containers, run `node /app/smoke.mjs` inside the running broker. The check creates two test identities, tests isolated workspaces, shell commands, duplicate action handling, a public Chromium page and screenshots, then removes its temporary containers and volumes.

## MCP

[The MCP client](../lib/mcp.ts) uses the SDK’s Streamable HTTP transport for initialisation, discovery and calls. Production connections require public HTTPS endpoints. DNS is validated at connection time and redirections and private addresses are rejected. Agents can call only entries in `allowedTools`. An MCP server’s `readOnlyHint` cannot grant execution permission.

For local protocol tests, `ROOST_MCP_DEV_ORIGINS` can allow exact loopback origins. This setting has no effect in production. A connection failure after a tool call was dispatched yields an `uncertain` outcome for the application to reconcile.
