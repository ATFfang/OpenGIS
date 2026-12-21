<p align="center">
  <img src="resources/icons/app-icon.png" alt="OpenGIS" width="120" />
</p>

<h1 align="center">OpenGIS</h1>

<p align="center">
  <a href="README.zh.md">中文</a> |
  <strong>English</strong>
</p>

<p align="center">
  <strong>Agent-driven open-source GIS desktop app — geospatial analysis, cartography, automation & knowledge retention with natural language</strong>
</p>

<p align="center">
  <a href="#1-introduction">Introduction</a> •
  <a href="#2-feature-overview">Features</a> •
  <a href="#3-architecture">Architecture</a> •
  <a href="#4-getting-started">Getting Started</a> •
  <a href="#5-development-guide">Development</a> •
  <a href="#6-roadmap">Roadmap</a> •
  <a href="#7-license">License</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue" alt="Platform" />
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License" />
  <img src="https://img.shields.io/badge/electron-30.x-47848F?logo=electron" alt="Electron" />
  <img src="https://img.shields.io/badge/python-3.11+-3776AB?logo=python&logoColor=white" alt="Python" />
  <img src="https://img.shields.io/badge/react-18.x-61DAFB?logo=react" alt="React" />
  <img src="https://img.shields.io/badge/maplibre-4.x-396CB2" alt="MapLibre" />
</p>

---

<p align="center">
  <a href="https://youtu.be/4QIbiPl47XU">
    <img src="https://img.youtube.com/vi/4QIbiPl47XU/maxresdefault.jpg" alt="OpenGIS Demo" width="600">
    <br>
    <img src="https://img.shields.io/badge/▶_Watch_Demo-red?style=for-the-badge" alt="Watch Demo">
  </a>
</p>

## 1. Introduction

OpenGIS is an Agent-based open-source GIS desktop application. It is not a simple "map + chat box" — it brings **GIS data management, map rendering, spatial analysis, cartographic export, reusable operations, memory systems, and tool governance** together in a single desktop environment.

The project is under active development. The current goal is not to replace all capabilities of ArcGIS Pro / QGIS, but to explore a more natural way of working with GIS: users describe intent in natural language, and the Agent reads data, runs code, calls map capabilities, generates charts, accumulates scripts and Operations within a governed tool system — with results displayed directly on the map, in Chat, or as exported map files.

<p align="center">
  <img src="resources/assets/0.png" alt="Main UI: Map + Chat + Multi-panel Layout" width="100%" />
</p>
<p align="center"><sub>Main UI: Left — Resources / Layers / Operation panels · Center — Map / Code · Right — Agent Chat.</sub></p>

<br>
<p align="center">
  <img src="resources/assets/用例1.png" alt="Use Case 1" width="100%" />
</p>

<br>
<p align="center">
  <img src="resources/assets/用例2.png" alt="Use Case 2" width="100%" />
</p>

<br>
<p align="center">
  <img src="resources/assets/1.png" alt="Agent Chat: Streaming Code, Tool Calls, Chart Output" width="100%" />
</p>
<p align="center"><sub>The Agent can read data, execute Python, generate charts, and display images / map results back in the chat and on the map.</sub></p>

<br>
<p align="center">
  <img src="resources/assets/2.png" alt="GIS Data Loading with Multiple Renderers" width="100%" />
</p>
<p align="center"><sub>Supports vector, raster, categorized styling, graduated styling, style variables, layer ordering, map camera control, and more.</sub></p>

## 2. Feature Overview

### 2.1 Agent Capabilities

- **Function-call Agent Loop**: Structured tool calls as the primary path, avoiding the old CodeAct era of guessing code blocks and tool calls from plain text.
- **Code Execution**: Controlled Python execution for ad-hoc GIS analysis, data cleaning, charting, and long-tail algorithm validation.
- **Tool Governance**: All tools go through unified schema, permissions, result normalization, event archiving, and frontend display.
- **Memory & Knowledge Retention**: Structured MemoryStore, ContextProjector, KnowledgeExtractor, and FailureMemory jointly manage context and experience.
- **Operation Reuse**: A complex analysis can be distilled into an editable, verifiable, runnable, workspace-shareable Operation.

### 2.2 GIS & Map Capabilities

- **Vector Data**: GeoJSON, CSV, Shapefile, KML, GeoPackage, and other common formats.
- **Raster Data**: GeoTIFF / TIFF parsing, hybrid frontend/backend rendering, server-side tiles, color ramps, and transparency control.
- **Map Rendering**: MapLibre GL JS with point / line / polygon, categorized styling, graduated styling, size variables, opacity variables, ordering variables, labels, filters, and highlights.
- **3D View**: Map pitch / bearing control with basic extrusion styles.
- **Agent cartography**: Export high-resolution maps from Chat with map frames, scale bars, north arrows and legends. Save PNG and PDF layouts and revise them in later turns.
- **Data Pivot**: Layers / files can open a data pivot panel with tables, statistics, field distributions, and Agent analysis results displayed separately.

### 2.3 Automation & Extensibility

- **Operation**: Software-level atomic operations with input/output schemas, dependencies, code, documentation, and run history.
- **Project Skills**: Skills are project-level capability / knowledge packages, distinct from tools. Tools are functions the Agent can call directly; Skills are user-injected context, flows, constraints, or capability sets.
- **Run Archive**: Every Agent execution round is archived as an event stream of tool calls, MessageParts, artifacts, and metadata.

## 3. Architecture

### 3.1 Process Model

Each turn uses an isolated TypeScript Pi process running on the Node.js runtime bundled with Electron. Python hosts sessions, permissions, GIS tools and the execution sandbox.

```text
Electron 45 / Node 24
  React UI + MapLibre ↔ Pi (local map channel)
        ↕ WebSocket JSON-RPC
  Python host (sessions, memory, approvals, archives)
        ├── stdin/stdout JSON Lines ↔ Pi Agent Core (TypeScript) ↔ LLM
        ├── ToolRuntime → GIS / OSM / data sources / Operations
        └── execute_code / run_script_file → Python subprocess
```

| Layer | Technology | Responsibilities | Key Directories |
|---|---|---|---|
| Electron Main | Electron 45 + Node | Window, menu, IPC, Python sidecar lifecycle | `electron/` |
| Renderer | React 18 + TypeScript + Zustand | UI, map, layer state, reverse RPC handlers | `src/features/`, `src/services/`, `src/stores/` |
| Map Engine | MapLibre GL JS | WebGL map, source/layer sync, export | `src/features/map/` |
| Python | FastAPI + uvicorn | JSON-RPC, ToolRuntime, GIS | `python-backend/opengis_backend/` |
| Python Execution | subprocess runner | Agent-generated Python code execution | `agent/execution/` |
| Pi | TypeScript + pi-agent-core + pi-ai + pi-coding-agent | Agent loop, streaming, tool calls, compaction | `electron/agent/pi.ts` |

### 3.2 Communication: Bidirectional JSON-RPC

The Renderer and Python sidecar communicate over a single WebSocket channel using JSON-RPC 2.0, supporting both directions:

```text
Renderer -> Python
  chat.user_message
  rpc.code.run_script
  rpc.runs.list / get
  rpc.agent.*

Python -> Renderer
  rpc.agent.open_map_channel
  rpc.ui.ask.*
  chat / event notification

Pi -> Renderer (desktop)
  rpc.ui.map.*
```

The frontend `src/services/pythonClient.ts` handles WebSocket connection, request timeouts, notification dispatch. Inbound `rpc.ui.*` notifications go to `src/services/rpc/handlers/` and ultimately write to Zustand stores or directly invoke MapEngine.

Key principles:

- **Map state lives in the frontend**: Python does not hold MapLibre handles; all layer state is authoritative in the frontend store.
- **Heavy computation in Python**: Spatial analysis, raster processing, and Operations run in Python.
- **UI operations via reverse RPC**: The first map action opens a local connection for that run. Pi then invokes renderer `rpc.ui.map.*` handlers directly.

### 3.3 Agent Architecture

Pi handles provider requests, streaming and tool calls. Only OpenGIS tools selected for the run are registered. They execute sequentially through the Python host, which checks names, arguments and permissions. Connection checks and title generation use the same Pi adapters with no tools.

Pi manages automatic context compaction. Before each inference, including after tool results, `transformContext` uses Pi AI token estimates and the Pi SDK's threshold, cut point and incremental summary functions. Python persists the raw transcript, summary and resume offset. Disabling compaction preserves existing checkpoints and stops new summaries.

Development and backend tests run `electron/agent/pi.ts` directly after dependency installation. Pi selects an initial set of tools for the task and can activate other permitted groups with `load_tools`. A single acknowledged request updates layer style and visibility. The Python execution subprocess starts on demand and is reused until the task ends.

| Module | Responsibilities | Directory |
|---|---|---|
| Pi bridge | JSON Lines, tool dispatch, cancellation | `agent/pi_bridge.py` |
| `agent/execution/` | ToolRuntime, tool schema, parameter validation, Python execution, auto-install | `agent/execution/` |
| `agent/context/` | ContextManager, ContextProjector, MemoryStore, checkpoint persistence, failure memory | `agent/context/` |
| `agent/session/` | SessionCoordinator, queue, run session, inbox | `agent/session/` |
| `agent/governance/` | AgentProfile, PermissionRuntime, permission rules | `agent/governance/` |
| `agent/telemetry/` | EventLog, MessagePart, RunArchive, script archive, artifacts | `agent/telemetry/` |

#### 3.3.1 Function-call First

OpenGIS now uses function calls as the primary Agent path. The model outputs structured tool calls, and the framework executes tools by schema and returns structured results. Python code execution remains a tool but is no longer the loop control protocol.

This addresses several issues from the old CodeAct:

- Agent reply text is no longer mistakenly executed as Python code.
- Tool parameters are constrained by schema, not natural language parsing.
- The frontend can uniformly display tools, code, artifacts, Operations, and errors.
- Permission approval, tool pruning, result compression, and run archiving all have unified entry points.

#### 3.3.2 MessagePart Display Protocol

Agent output is no longer a single mixed block of text, but event-driven `MessagePart[]`:

| Part Type | Purpose |
|---|---|
| `text` | Normal Agent reply |
| `tool` | Tool call and result |
| `code` | Generated / executed Python code |
| `artifact` | Images, reports, files, layers, etc. |
| `operation` | Operation run block |
| `progress` | Current bottom status bar |
| `plan` | Plan progress |
| `error` | Errors and interruptions |

The frontend Chat directly renders MessageParts. Default tool calls are collapsed; Python code is collapsible; execution output is compressed by default; images and locally-referenced Markdown resources are rendered through secure path conversion.

Cancellation stops the current Pi process and interrupts the Python executor. A run defaults to 48 provider requests, 128 tool calls and 64 Python executions. Profiles can override these limits.

### 3.4 Boundaries: Tool, Skill, Operation

Current naming conventions:

| Name | Definition | Example | Lifecycle |
|---|---|---|---|
| **Tool** | A function the Agent can call directly, with schema, permissions, and result structure | `read_file`, `edit_file`, `add_layer` | Built into code |
| **Skill** | A user / project injectable knowledge, flow, constraint, or capability package that can influence context and tool selection | External skill packages, project-level docs | Project / user level |
| **Operation** | A reusable software-level atomic operation with input/output schemas, dependencies, main program, docs, and run history | DBSCAN clustering, KDE, format conversion | Built-in + workspace |

Legacy code sometimes called tools "skills." In the new architecture, avoid mixing: **Tools are tools, external capability packages are Skills, reusable algorithms are Operations.**

### 3.5 Tool Runtime

All tools are centralized in `python-backend/opengis_backend/tools/`:

| Tool Group | Representative Tools | Description |
|---|---|---|
| File | `read_file`, `write_file`, `edit_file`, `list_directory`, `glob`, `grep` | Fuzzy matching, diff output, read protection, file suggestions |
| Web | `webfetch`, `websearch` | Fetch web pages, real-time search |
| Map | `list_layers`, `add_layer`, `update_layer_style`, `set_categorized_style`, `set_graduated_style`, `set_layer_order` | Invoke renderer map handlers through the Pi channel |
| Raster | `add_raster`, `get_raster_info`, `set_raster_style` | TIFF / GeoTIFF / server-side tiles / color ramps |
| OSM | `osm_call` | Nominatim + Overpass for OSM data |
| DataSource | `datasource_call` | Built-in data sources |
| Operation | `list_operations`, `run_operation`, `edit_operation`, `validate_operation` | Run and maintain reusable operations |
| Report | `export_map_snapshot`, `write_report_section`, `export_report_pdf` | Reports and export |
| Subagent | `run_subagent` | Sub-agent execution |
| Debug | `debug_agent_context` | Context and tool exposure debugging |

ToolRuntime is responsible for:

- Registering Python functions as LLM-visible JSON schemas.
- Performing parameter validation and permission decisions before execution.
- Normalizing output, truncating large results, and generating artifact pointers after execution.
- Writing tool calls / results to RunArchive and MessagePart.
- Projecting frontend UI events into a unified stream.

### 3.6 Memory & Context

The new memory system is no longer centered on injecting a single `memory.md`, but is organized in layers:

```text
MemoryStore
  facts          # Stable facts: projects, files, layers, user preferences
  recipes        # Reusable operation steps and debugging experience
  dataset_cards  # Dataset field, range, statistical summary, path
  failure_memory # Repeated errors, failure causes, fix suggestions

ContextProjector
  -> Retrieves relevant memory based on current user intent
  -> Combines recent turns / working state / artifacts
  -> ProviderProjector generates the complete provider request
```

Key points:

- **Task-based retrieval**: Not all history is stuffed into the system prompt; relevant facts are selected per turn.
- **Complete request budget**: Context trimming considers not just message history, but also system prompt, tools, memory, artifacts, and provider format.
- **Failure memory**: Consecutive tool failures, missing packages, and signature misuse accumulate as failure memory to avoid repeating mistakes.
- **Knowledge extraction**: After a run, KnowledgeExtractor extracts facts, recipes, and dataset cards.
- **User instructions**: Global preferences and project-level preferences are managed separately.

### 3.7 RunArchive & Event-Sourced UI

Every Agent run writes to `.opengis/runs/<run_id>/`:

```text
meta.json
events.jsonl
message_parts.jsonl
tool_calls.jsonl
artifacts.jsonl
steps.jsonl
```

This event-sourced structure enables the frontend to:

- Render Chat in real time.
- Recover historical runs.
- Display tool calls, code, Operations, and Artifacts.
- Detect abnormal endings and backfill running status.
- Offload long outputs to artifact pointers to prevent UI and context from freezing on large JSON.

### 3.8 Operation Architecture

Operation is a more stable reuse unit than scripts. It distills a complex exploration into a reusable, modifiable, verifiable atomic capability.

An Operation contains:

```text
operation/
  manifest.json      # Name, description, input/output schema, dependencies, version
  main.py            # Single entry point
  README.md          # Usage instructions
  examples/          # Example parameters
  runs/              # Run history
```

Two types of Operations:

- **Built-in Operations**: Shipped with OpenGIS source, shared across all workspaces.
- **Workspace Operations**: Created in user projects, can be promoted to built-in.

The Agent can:

- Query Operations.
- Construct parameters by schema and run.
- Read Operation code and fix after a failed run.
- Promote stable scripts to Operations.

The frontend Operation panel uses a list + detail structure, and Chat also displays run status and results as independent Operation blocks.

### 3.9 Map & Rendering Architecture

The frontend map is managed by `src/features/map/engine/MapEngine.ts`. Renderers are split across `src/features/map/renderers/`:

| Renderer | Purpose |
|---|---|
| `circleRenderer` | Points / multi-points |
| `lineRenderer` | Lines / multi-lines |
| `fillRenderer` | Polygons |
| `categorizedRenderer` | Categorized coloring |
| `graduatedRenderer` | Numeric graduated |
| `symbolRenderer` | Icons / labels |
| `rasterRenderer` | Raster |
| `extrusionRenderer` | 3D extrusion |

Layer data parsing is in `src/services/geo/parsers/`. Large vector data uses handle-based strategies to avoid repeatedly stuffing entire GeoJSON into the React store. Raster data supports both frontend parsing and backend server-side tile paths.

The style system supports:

- Point color, size, opacity, stroke.
- Line color, width, opacity, dashes.
- Fill, border, separate fill and border opacity.
- Categorized and graduated coloring, explicit color mapping.
- Size variables, opacity variables, ordering variables.
- Labels / symbols / legends / filters.

### 3.10 Raster Architecture

Raster loading uses a hybrid frontend/backend strategy:

- **Frontend lightweight parsing**: Suitable for small GeoTIFFs, using `geotiff.js` to read and render as image sources.
- **Backend RasterService**: Suitable for larger TIFF / multi-band data; reads statistics, generates tiles, applies color ramps.
- **Style editing**: Supports ramp, custom stops, source value stops, transparency, and stretch min/max.
- **Agent awareness**: `get_raster_info` lets the Agent read dimensions, bands, statistics, and color ramp state.

Mainstream WebGIS typically renders server-side rasters as PNG / JPEG tiles or Cloud Optimized GeoTIFF window reads. OpenGIS currently uses PNG tiles and image sources, with potential future enhancement for COG / pyramids / overviews.

### 3.11 Agent Cartography

Use Chat to export map layouts with configurable paper size, titles, legends, scale bars and north arrows. OpenGIS supports PNG, PDF, map books, and georeferenced exports of eligible map frames. See the [cartography specification](docs/agent-cartography.spec.md).

### 3.12 Permissions & Security

OpenGIS is not a hard sandbox product, but provides multiple safety layers:

| Layer | Mechanism |
|---|---|
| WebSocket | Local loopback + startup token |
| ToolRuntime | Tool permission policy: ask / allow / deny |
| Shell / File | Risk action logging, approval UI, read-before-write protection |
| RunArchive | Complete event and tool call audit trail |
| Workspace | Git snapshot, rollback capable |
| Python Execution | Subprocess isolation, interruptible, process tree cleanup |

### 3.13 Project Directory

```text
OpenGIS/
  electron/                         # Electron main / preload
  src/
    features/
      chat/                         # MessagePart Chat UI
      map/                          # MapLibre engine / renderers / identify
      layers/                       # Layer management and style panel
      assets/                       # File asset browsing
      operations/                   # Operation UI
      pivot/                        # Data pivot
      settings/                     # Settings
    services/
      rpc/                          # Frontend JSON-RPC dispatcher / handlers
      geo/                          # Data types, parsers, raster / vector tools
    stores/                         # Zustand stores
  python-backend/
    opengis_backend/
      agent/                        # Agent architecture
      tools/                        # Tool registry and built-in tools
      integrations/                 # GIS / OSM / datasource
      operations/                   # Built-in Operations
      runs/                         # RunArchive
      rpc/                          # WebSocket JSON-RPC handler
      workspace/                    # Workspace snapshot
  resources/                        # Icons, screenshots, static assets
  docs/                             # Design records and bug scans
```

## 4. Getting Started

### 4.1 Prerequisites

| Dependency | Version | Required | Description |
|---|---|---|---|
| Node.js | >= 22.19.0 | Yes | Frontend, Electron, build |
| Python | >= 3.11 | Yes | Python sidecar and GIS tools |
| Git | Any | Yes | Workspace snapshot / run rollback |
| LLM API Key | OpenAI / Anthropic / DeepSeek / MiniMax / GLM / Ollama, etc. | Required for Agent | Basic map features do not require LLM |
| GDAL / Rasterio wheels | Matching Python environment | Recommended | Raster / Shapefile / GeoPandas capabilities |

### 4.2 Clone the Repository

```bash
git clone <repo-url>
cd OpenGIS
```

### 4.3 Install Frontend Dependencies

```bash
npm install
```

### 4.4 Install Python Backend Environment

```bash
npm run setup:python
```

This command creates a shared virtual environment in the user data directory and installs Python dependencies. Both dev mode and packaged applications reuse this environment, avoiding the need to maintain two sets of Python dependencies between source and installed locations.

Typical paths:

```text
macOS:   ~/Library/Application Support/opengis/venv
Windows: %APPDATA%/opengis/venv
Linux:   ~/.config/opengis/venv
```

If GDAL, Fiona, or Rasterio fail to install on Windows / macOS, use conda for binary dependencies first:

```bash
conda install -c conda-forge geopandas rasterio fiona pyproj shapely -y
npm run setup:python
```

### 4.5 Start Development Mode

```bash
npm run dev:electron
```

Startup sequence:

1. electron-vite starts the renderer dev server.
2. Compiles Electron main / preload.
3. Electron main launches the Python sidecar.
4. Renderer connects to the sidecar WebSocket via token.

Once the window and Python ready status appear, you're good to go.

### 4.6 Configure the Model

Open Settings / Model:

| Field | Description |
|---|---|
| Provider | OpenAI, Anthropic, DeepSeek, MiniMax, GLM, Ollama, etc. |
| Protocol | OpenAI Compatible or Anthropic Compatible |
| Base URL | Model service endpoint |
| API Key | Saved locally |
| Model Name | Specific model ID |

Click Test Connection to verify. After saving, send "hello" to the Agent; seeing a streaming reply means the pipeline is working.

### 4.7 Open a Workspace

Use File / Open Workspace to select a project directory. OpenGIS creates `.opengis/` under the workspace:

```text
.opengis/
  runs/
  operations/
  contexts/
  memory/
  permissions.json
  map-layers.json
```

Different workspaces have independent layers, runs, Operations, and memory.

## 5. Development Guide

### 5.1 Common Commands

```bash
npm run dev:electron     # Start desktop dev mode
npm run typecheck        # TypeScript type checking
npm test                 # Frontend unit tests
npm run build            # Build main / preload / renderer
npm run dist:mac         # macOS packaging
npm run dist:win         # Windows packaging
npm run dist:linux       # Linux packaging
```

Backend test example:

```bash
"$HOME/Library/Application Support/opengis/venv/bin/python" -m unittest discover -s python-backend/tests
```

Windows PowerShell path is typically:

```powershell
& "$env:APPDATA/opengis/venv/Scripts/python.exe" -m unittest discover -s python-backend/tests
```

### 5.2 Adding a Tool

1. Create or modify a tool file in `python-backend/opengis_backend/tools/builtin/`.
2. Use `@tool(...)` to declare name, group, parameters, and return description.
3. Access workspace, conversation, notify, and other context via `ToolContext`.
4. For map operations, prefer sending `rpc.ui.map.*` reverse RPC; do not maintain map state in Python.
5. Add tests covering at least parameter validation and return structure.

### 5.3 Adding Map Capabilities

Map capabilities typically require changes on both sides:

1. Backend tool: Declare the Agent-callable entry point.
2. Frontend RPC handler: Receive `rpc.ui.map.*` in `src/services/rpc/handlers/map/`.
3. Store: Extend `MapLayerDefinition` or `LayerStyle` if needed.
4. Renderer: Extend MapLibre paint / layout in `src/features/map/renderers/`.
5. UI: If users need manual control, add an edit entry in the layer or style panel.

### 5.4 Adding an Operation

Built-in Operations go in:

```text
python-backend/opengis_backend/operations/builtin/
```

Recommended structure:

```text
my_operation/
  manifest.json
  main.py
  README.md
  examples/
```

`manifest.json` should clearly describe:

- Input schema.
- Output schema.
- Python dependencies.
- Operation description.
- Applicable scenarios.

### 5.5 Windows Notes

- Paths may contain spaces and Chinese characters; use `Path` / JSON parameters, not shell string concatenation.
- Python venv paths and Electron packaging paths differ; avoid hardcoding macOS paths.
- Subprocess cancellation on Windows uses `CTRL_BREAK_EVENT` and `taskkill /F /T`; consider process tree cleanup when adding background processes.
- GDAL / Rasterio are recommended to use precompiled wheels or conda-forge.

## 6. Roadmap

- Stronger Operation marketplace: versioning, dependency locking, visual parameter forms, run benchmarks.
- Larger data rendering: vector tiles, WebGL aggregation, deck.gl / custom high-performance rendering evaluation.
- Stronger raster pyramids: COG, overviews, server-side window reads, time-series rasters.
- More mature skills integration: project-level skill registry, skill marketplace, permission isolation.
- Stricter permission modes: configurable approval, persistent authorization, risk rule templates.

## 7. License

This project is licensed under the **MIT License**.

---

OpenGIS is under active development. This README describes the current mainline architecture, core implementation paths, and near-term evolution direction. If there are minor discrepancies between code and documentation, the code and tests are authoritative.
