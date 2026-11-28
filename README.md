# Roost

Roost is a self-hosted workspace where personal agents share a chat. Ask Research to check sources, have Files turn the findings into a comparison table, and let the Coordinator bring the results back to you. Agents run on the server. You can close the browser, come back on another device and see the conversation, task history and files.

[English edition](https://github.com/TiankuoJiao/roost-en) · [Original Chinese edition](https://github.com/TiankuoJiao/roost)

## Get started on Windows

Install Node.js 22 and Docker Desktop with Linux containers enabled. Start Docker Desktop, then open PowerShell and run:

```powershell
git clone https://github.com/TiankuoJiao/roost-en.git
cd roost-en
.\start.ps1
```

Open [Roost on this computer](http://127.0.0.1:3101). Sign in with the password generated in `.data/ACCESS.txt`. In **Settings**, enter your provider’s model name, service URL and API key. The provider must support JSON Schema structured outputs. Live tasks and evaluations use your provider’s model credits.

Try this in a chat containing the Coordinator, Research and Files:

> @Coordinator Ask Research to compare CSV and JSON using official documentation. Have Files save the comparison as formats.md, then give me the file and the two sources.

Run `.\stop.ps1` to stop the local services and `.\start.ps1` to resume them. Task records, permissions, memories and files persist on Docker volumes. A hosted deployment with an HTTPS endpoint lets phones and computers access the same workspace.

## How it works

- **Chat and handoffs.** Mention an agent to assign work directly, or invite custom agents to the chat. Each handoff checks the receiving agent’s membership and validates the summary and file references. Results return to the agent that delegated the work.
- **Tools and permissions.** Each agent gets its own on-demand Docker container, persistent files and Chromium browser. Commands, deletions, browser writes and external MCP calls require scoped permission. You can approve an action once, for a chat or until revoked. [Execution service](sandbox/README.md)
- **Memory and skills.** Roost records events by day, retrieves facts through a vector index and extracts reusable data transformations from successful tasks. Generated skills must pass independent tests before agents can use them. [Automatic skills](docs/automatic-skills.md)
- **Background work.** Inngest persists workflow steps and retries transient failures. If a write loses its receipt, the workflow pauses until someone checks the outcome, preventing duplicate actions. Task history shows tool receipts and handoffs.

Built with TypeScript, Next.js, React, the Vercel AI SDK, PostgreSQL, pgvector, Redis, Docker, MCP and Inngest.

## Evaluations

The evaluation suite contains [50 baseline cases](evals/golden.json), [10 file tasks](evals/practical-files.json) and [10 research and planning tasks](evals/practical-research.json). The 70 cases include 54 business tasks and 16 checks for behaviours such as approvals, refusals and recovery.

The English edition has a browser check for sign-in, navigation at desktop and phone widths, message retries and approval prompts. Run the app, then point the [UI check](components/ui-smoke.mjs) at it. It uses isolated responses so no model credits are needed.

```powershell
npm ci
$env:ROOST_UI_ORIGIN = 'http://127.0.0.1:3101'
node components/ui-smoke.mjs
```

On 28 November 2026, a live English test with GPT-4.1 asked the Coordinator to delegate a reminder to Calendar. Calendar created and read back exactly one entry, **Review portfolio**, for **15 January 2027 at 09:30 UTC** in an isolated test workspace. The Coordinator returned the verified title and time in English. This was a single end-to-end check.

The following figures are historical results from the **original Chinese edition** on 26 November 2026. In that live run, 68 of 70 cases passed. Two research tasks returned incomplete evidence after opening the official sources.

| Metric | Original Chinese run |
| --- | --- |
| Business tasks completed | 52/54 (96.3%) |
| Successful tool calls | 100/107 (93.5%) |
| Correct handoffs | 10/10 (100%) |
| New business tasks, first attempt | 18/20 (90%) |

To measure the English edition with your configured model, open **Evaluations**, select **Live model evaluation** and run the suite. The report lists the prompt, outcome, evidence and denominator for each metric. Engineering checks can also be run locally:

```powershell
npm ci
npm run build
npm run typecheck
npm test
npm run eval
```

## Licence

Roost is licensed under the GNU General Public License, version 3 or later (GPL-3.0-or-later). Third-party dependencies retain their own licences. [Licence text](LICENSE)
