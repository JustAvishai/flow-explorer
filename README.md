# Flow Explorer

Follow a local codebase from an entry point to the functions and services it reaches. Select a node to open its definition, or select an arrow to open the line that connects two nodes. The extension builds the map locally without LLM calls.

![Flow Explorer's Diagram view showing Program.Main calling OrderService.Dispatch, which calls OrderStore.Save](docs/screenshots/diagram.png)

## Install and open

1. Download the `.vsix` asset from the [latest GitHub release](https://github.com/JustAvishai/flow-explorer/releases/latest).
2. In desktop VS Code, open the Command Palette (`Cmd+Shift+P` on macOS or `Ctrl+Shift+P` on Windows and Linux). Run **Extensions: Install from VSIX…** and choose the downloaded file.
3. Open a local folder and click the **Flow Explorer** icon in the Activity Bar, or run **Flow Explorer: Explore Code Flow**. The installation applies across projects in that VS Code profile. To scan just one package in a monorepo, right-click its folder in Explorer and choose **Explore Code Flow**.

## Walk through a flow

The screenshots use Flow Explorer 0.3.2 and a small C# project. To try the version in this checkout, see [Develop locally](#develop-locally).

### Choose an entry point

Click **Entry point** above the diagram to see suggested starting points. In the example, choose `Program.Main()`. Type a symbol name or file path to search beyond the suggestions. You can also start from a saved source file by placing the caret inside a method and running **Flow Explorer: Explore Flow from Cursor**.

![The Choose a starting point picker suggests Program.Main() in Program.cs](docs/screenshots/starting-point.png)

### Follow a call into source

In **Diagram**, follow the arrow from `OrderService.Dispatch` to `OrderStore.Save`. Click its **calls** label to open the call site beside the diagram. Click the **OrderStore.Save** node to open the method definition instead.

The same connection is available in **Drill Down**. Expand the chevron beside `OrderService.Dispatch`, then click **calls** above `OrderStore.Save`. VS Code selects `OrderStore.Save(orderId)` on line 5 of `OrderService.cs`.

![Drill Down shows the selected call to OrderStore.Save, with the call site highlighted on line 5 of OrderService.cs in the adjacent editor](docs/screenshots/drill-down-source.png)

| View | When to use it |
| --- | --- |
| **Diagram** | See the direction of the flow and where branches lead. Select a node and choose **Start here** to make it the new entry point. |
| **Drill Down** | Follow one branch at a time. When an arrow summarizes several calls, **Trace** reveals the intermediate steps. **Also calls** links to helper definitions. |
| **Overview** | Browse individual calls, declarations, imports, and configuration connections from the selected entry. |

## What the map can trace

| Source | Available connections |
| --- | --- |
| JavaScript and TypeScript, including JSX and TSX | Local ES module and CommonJS references, resolved function and method calls, constructors, exports, JSX components and event handlers, and supported Express route registrations. |
| Node and frontend package manifests | Literal npm launch scripts and aliases, package mains, CLI binaries, explicit export targets, and common Vite and Create React App launches. Nested packages are indexed separately. |
| Python and Terraform | Python module and function entry points, local Python calls, FastAPI routes, and supported Google Cloud Pub/Sub, Cloud Run, and BigQuery connections. This analyzer needs Python 3.9+ on the extension host. |
| Containerized Python backends | Literal Dockerfile launches for Uvicorn, Python modules, and AWS Lambda Python handlers. FastAPI router mounts supply the full request paths. Same-origin JavaScript fetch calls and local wrappers that forward a URL can link to a unique matching mounted route. |
| C#, Go, and Rust | Install **C#** (Microsoft), **Go** with `gopls`, or **rust-analyzer** in the VS Code profile that runs Flow Explorer. Open the project folder and let the language server index it. If the first scan shows only files, run **Flow Explorer: Refresh Flow Map** after indexing. |
| Other source languages | The extension reads document symbols and outgoing calls from the installed VS Code language providers. An outline-only provider gives file and declaration navigation. With neither feature, you can still open source files from the map. |

JavaScript and TypeScript analysis ships with the extension and works offline without Python or an npm install in the project. The bundled analyzers read saved source and configuration. They do not run project scripts. Other languages use the providers enabled in your VS Code environment.

A call, a callback registration, a module import, and a file that defines a symbol are labeled separately. The graph shows paths the source supports. Runtime-only dispatch and service links that no analyzer or provider can resolve can be absent. Mixed projects share one entry selector. A cross-language call needs evidence that connects its two sides.

Dependencies, build products, binary files, and oversized files are excluded. Scans are bounded. Check **scan notes** for partial coverage. Saving a source file refreshes an open map. Use **Flow Explorer: Refresh Flow Map** after external edits or renames.

The Diagram view uses the bundled Archify 3.4.0 architecture renderer. Flow Explorer builds its input from the local analyzer and editor-provider graph. Layout runs in a local worker and requires no LLM, account, API key, or separately installed skill. Each diagram shows up to 12 distinct nodes and one path per visible source–destination pair. **More connections** opens **Overview** when the diagram has been condensed. Renderer licenses and attribution ship in `vendor/archify/`.

## Develop locally

Open this extension's folder in desktop VS Code and press **F5**. In the Extension Development Host, open the project you want to inspect. To install this checkout in your regular VS Code profile, build a VSIX from the repository root, then use **Extensions: Install from VSIX…** to install the generated file.

```sh
npx @vscode/vsce package --no-dependencies --skip-license
```

Run the JavaScript regression suite with `npm test` using Node 20 or later. Run the Python analyzer tests with `python3 tests/backend_test.py`.

The bundled TypeScript compiler is version 6.0.3. Its license and third-party notices are included in `vendor/typescript/`.
