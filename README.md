# Roost · A persistent multi-agent personal assistant

Roost is a group chat for personal assistants that you can use in a phone or desktop browser. Ask Research to look up sources, have Files organise the findings into a table, and let the Coordinator summarise them. The agents work on the server and can keep going after you close the page. Reopen the chat to check progress, inspect tool receipts and download the files they produced.

## Run locally

Install Node.js 22 and Docker Desktop with Linux containers enabled. Start Docker Desktop on Windows, open PowerShell in the repository root and run:

```powershell
.\start.ps1
```

Open [Roost on this computer](http://127.0.0.1:3101) and sign in with the password written to `.data/ACCESS.txt` on first launch. In **Settings**, enter your model endpoint, model name and API key. The model must support JSON Schema structured outputs. Your provider bills for model calls.

Run `.\stop.ps1` to stop the services and `.\start.ps1` to resume them. Docker volumes store tasks, approvals, memories and each agent’s files. Once deployed, the same HTTPS address works on phones and computers.

## Features

- **Group chat and handoffs.** Assign work with `@name` and invite custom agents into a chat. Each handoff checks room membership, the task summary and file references. When a subtask finishes, the result goes back to the agent that assigned it.
- **Tool execution.** Each agent starts its own Docker container on demand and uses shell, file and Chromium browser tools. Deletions, scripts, browser actions that change data, and external MCP calls require approval. Grants can cover one action, the current chat or future sessions. Long-term grants can be revoked. [Execution environment](sandbox/README.md)
- **Memory and skills.** Roost records task events by date and uses a vector index to retrieve facts with their sources. Reusable data-processing steps from successful tasks can become skills. Each skill must pass tests on independent examples before later tasks can use it. [Automatic skills](docs/automatic-skills.md)
- **Background tasks.** Inngest runs durable workflow steps and handles retries. If the outcome of a write is unclear, the task pauses for verification to avoid repeating the action. Task cards show the history of actions and handoffs.

Roost uses TypeScript, Next.js, React, the Vercel AI SDK, PostgreSQL, pgvector, Redis, Docker, MCP and Inngest.

## Evaluations

In a live-model benchmark, Roost passed 68 of 70 cases. It completed 52 of 54 business tasks. The other 16 cases checked behaviours such as approvals, refusals and recovery from failures. Business tasks, tool calls and agent handoffs were scored separately.

| Metric | Result |
| --- | --- |
| Business task completion rate | 52/54 (96.3%) |
| Tool call success rate | 100/107 (93.5%) |
| Handoff accuracy | 10/10 (100%) |
| First-attempt completion rate on new business tasks | 18/20 (90%) |

One unfinished task asked the agents to verify the summer bank holiday dates for two UK locations. The other asked them to choose between two attractions based on walking distance. In both cases, the agents opened the official sources but missed information needed for the answer. [Baseline cases](evals/golden.json) · [File tasks](evals/practical-files.json) · [Research and collaboration tasks](evals/practical-research.json)

Open **Evaluations** in the running app to start a live-model evaluation and inspect individual results. To run the engineering checks in a development environment:

```powershell
npm ci
npm run build
npm run typecheck
npm test
```

## Licence

Roost is distributed under the GNU General Public License, version 3 or later (GPL-3.0-or-later). Third-party dependencies retain their respective licences. [Full licence](LICENSE)
