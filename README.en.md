<h1 align="center"><img src="./docs/images/trio.svg" width="40" alt=""> Trio</h1>

<p align="center"><strong>One request. Parallel implementation. Independent review.</strong><br>
Connect your coding tools on a canvas and inspect the changes before merging.</p>

<p align="center">
  <a href="https://github.com/ZaneLiu114514/Trio/releases/latest"><strong>Download latest ↗</strong></a> ·
  <a href="./docs/media/trio-demo.mp4">Watch the demo</a> ·
  <a href="./docs/workflows/README.md">Workflows and submissions</a> ·
  <a href="https://github.com/ZaneLiu114514/Trio/issues">GitHub Issues</a> ·
  <a href="./README.md">简体中文</a>
</p>

<p align="center">
  <a href="./docs/images/canvas.png"><img src="./docs/images/parallel.png" width="820" alt="Carbon assigns the API to Astra and the search UI to Opus in a desktop simulation"></a>
</p>

Trio is a desktop workspace for AI coding. Describe a feature once, split work across Git worktrees, and review the combined result. If only the UI needs another pass, rerun that node while keeping the API work.

> [Trio v1.6.0](https://github.com/ZaneLiu114514/Trio/releases/tag/v1.6.0) lets you choose scripts and MCP tools for each node. Share a workflow or a single node with its skill files, dependency manifests and permissions using a code or a JSON package.

## Download and install

Choose Windows x64, macOS Apple Silicon, or Linux x64 from the [latest release](https://github.com/ZaneLiu114514/Trio/releases/latest). The app includes its runtime. Skill scripts require their own interpreters and dependencies. Windows builds are unsigned. macOS builds are not Developer ID signed or notarized. Check the release's `SHA256SUMS.txt` before opening a download.

## What you can do

- Let Neon select a workflow at send time or pin a graph manually.
- Use the workflow canvas to drag nodes, connect stages, change models, and save reusable templates.
- Split frontend and backend work into isolated Git worktrees.
- Keep independent review, terminal verification, failure decisions, and manual merge in the same run.
- Choose a model on each node. Set its CLI and API priority once in Settings.

## Quick start

1. Install Git and choose **立即体验** for a guided practice run. Simulated models edit a separate sample repository. Review the local diff and confirm the acceptance condition. No API key is required.
2. For your own task, connect your coding tools, open a Git repository and describe the change. Automatic routing defaults to Neon through its configured CLI or API routes. Local classification and an offline fallback are available.
3. Enter private acceptance criteria or a trusted command. For regression fixes you can require failure on the original commit and success on the delivery commit. Inspect the logs and diff before merging.
4. Before merging, select a completed coding, verification or review node to preview and rerun its dependencies downstream. Existing changes stay in place, the call budget carries over and the delivery needs fresh acceptance.
5. Capture reviewed steps as a project SOP. Authorize reuse on compatible tasks, or opt out for a single run. QQ phone notifications are off by default for new profiles.

## Per-node skills and tools

Open **Skill 与 MCP** in the node editor. Import Markdown or a skill directory with references, scripts, and dependency manifests. Install dependencies and try scripts locally before granting the model access to each script. Select individual MCP servers or tools for each node.

Scoped MCP follows the configured route order. APIs use native tool calls. CLI and SDK requests go through Trio's authorized tool relay, which can require additional model calls. Cloud calls may incur charges. Shared codes and packages can carry the referenced skill files and MCP setup. Recipients can inspect files and permissions, import just the structure, or restore access and install dependencies together. Review all files and service addresses before sharing. Supply local credentials and machine-specific paths on the receiving device. Skill scripts run with the current user's privileges. [Read the workflow guide](./WORKFLOWS.md#给节点绑定-skill-和-mcp).

## Community workflows

Try [Project list search and pagination](./docs/examples/project-list.trio.json) in a practice repository. This simulation keeps terminal verification and automatic merge disabled. Explore the [catalog](./docs/workflows/README.md) and [machine-readable index](./docs/workflows/index.json).

**We welcome submissions.** Export a sanitized simulation, add it to the catalog and run `npm run test:workflows`. Open a pull request with an example prompt, expected checks and what you actually verified, or propose a workflow in [Issues](https://github.com/ZaneLiu114514/Trio/issues/new).

## Models and local services

In **设置 → 通道与凭据 → 模型通道优先级**, choose a model, add endpoints, and use the arrows to set priority. For example, Neon can try its CLI, then API 1, then API 2. Each independent API has its own base URL, key, protocol and optional deployment name. Classification, execution, reviews and SOPs use the same order. Each attempt counts toward the budget. Trio stops after the first success and blocks automatic replay after detected writes. Workflow shares omit these settings.

Configure a CLI, SDK, API endpoint, or local model from **设置 → 通道与凭据** and **设置 → 系统与自定义模型 → 本地模型**. The available models, quotas, and costs depend on your setup. A local model only affects the node to which it is bound. Other nodes, tools, commands, and notifications may still use the network.

See the [workflow guide](./WORKFLOWS.md) for routing, local models, verification gates, sharing, and failure decisions. Trio is licensed under [GNU AGPL-3.0-only](./LICENSE). Remove credentials and private information before opening an issue.
