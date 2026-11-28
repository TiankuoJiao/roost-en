# Learning skills from completed tasks

After a task succeeds, Roost checks its tool receipts for data processing steps that another task could reuse. Learning runs in the background. An agent can discover a published skill, give it fresh inputs and use the result in a new task.

## From task to skill

1. Task completion records the learning event and its source. If dispatch is interrupted before enqueueing, the event dispatcher can send it again. Each source task creates at most one learning record.
2. The learner accepts successful file or computation receipts from the same owner and agent. Failed, cancelled, uncertain, evaluation and historical tasks are excluded. Chat-only tasks produce no candidate, and a task that already used a skill does not create another copy.
3. The model proposes a purpose, input parameters, explicit output rules, a self-contained JavaScript `run(input)` function and at least two distinct examples. Credentials, paths, accounts and previous answers cannot be encoded as defaults.
4. A separate model request sees the source evidence and the input/output contract. It reviews the purpose and creates at least two new inputs with exact expected outputs. It has no access to the candidate code or the first model’s examples. Overlapping inputs do not count as independent tests.
5. Each example runs in a fresh Docker container with no network, credentials or user workspace. The server compares the actual JSON result against the expected value, then repeats one independent example to check repeatability.
6. Publication requires all checks to pass. The version digest covers code, parameters and the contract. Each receipt binds that version to a specific input and expected output. Recovery, publication and discovery all verify the recorded evidence.

Inngest retries temporary model or execution failures. The **Memory and skills** page shows the source task, learning status, checks and failure reason.

## Reuse and approval

An agent can discover skills it is allowed to use when their verified version is enabled. To call `skill.run`, it provides the skill ID and a fresh `input` object. The server checks parameter names, types and size before execution. Agents use their regular tools to save outputs, send a message or interact with a web page.

Publication and permission are separate steps. An execution approval covers the agent, skill version and full input. Changes to the script, contract or inputs require an applicable new grant. A disabled skill stays disabled until re-enabled.

## Suitable tasks

Automatic skills support deterministic JSON transformations, including grouping totals, mapping fields, sorting, deduplication and formatting. Live research, subjective writing, purchases or steps tied to an authenticated browser session remain agent workflows. Verification covers the declared examples and independent tests. Future inputs must satisfy the published contract. Handwritten Python, JavaScript and shell skills retain their review process.

## Implementation and verification

| Component | Source |
| --- | --- |
| Learning records and publication | [Skill learning](../lib/skill-learning.ts) |
| Candidate generation and independent review | [Model calls](../lib/skill-learning-model.ts) |
| Skill contracts and discovery | [Contracts](../lib/skill-contract.ts) · [Discovery](../lib/learned-skills.ts) |
| Isolated execution | [Execution](../lib/skill-execution.ts) · [Runner](../sandbox/skill-runner.mjs) |
| Workflow and recovery | [Workflows](../lib/workflows.ts) · [Worker](../scripts/worker.ts) |
| Live HTTP verification | [Verification script](../scripts/verify-skill-learning.ts) |

With the full stack running, you can run a live end-to-end check:

```powershell
node --env-file=.data/runtime.env --import tsx scripts/verify-skill-learning.ts --include-dedupe
```

The check creates an agent and chat, runs a source task and waits for learning. It reuses the resulting skill on two fresh inputs and checks the downloaded files. It approves only the intended test calls, then archives the chat, disables the agent and saves a report. This check uses model credits.
