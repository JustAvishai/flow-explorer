# Flow Explorer

Explore a local codebase from an entry point or the symbol under your cursor. Each arrow links to the call, import, event binding, or configuration line that establishes the connection.

## Use in VS Code

1. Download the `.vsix` asset from the [latest release](https://github.com/JustAvishai/flow-explorer/releases/latest). In the VS Code Command Palette, run **Extensions: Install from VSIX…** and select the downloaded file.
2. Open a local project and click the **Flow Explorer** branching diagram icon in the Activity Bar. You can also run **Flow Explorer: Explore Code Flow**. In a monorepo, right-click a subfolder in Explorer to narrow the scan.
3. The sidebar lists the suggested entry points. Select one to show its diagram. Expand its arrows to browse outgoing connections and select a child to open its definition. Use the search icon or the diagram’s starting-point picker to find another symbol by name or file path.
4. **Diagram** draws a directed map of the selected entry. Select a node to open its source or **Explore calls**. Select an arrow label to see the call sites and conditions behind it. **Fit to width** fits a wide diagram in a split editor.
5. In **Drill Down**, click **Trace** beside an arrow to reveal the calls behind that branch. The final function’s **Also calls** links open helper definitions. Click a numbered step to open its call site, or use **Calls** to expand its outgoing connections.
6. **Overview** shows all individual connections from the entry point, including calls, declarations, and configuration links.

To start inside a specific function, place the caret in its saved source and run **Flow Explorer: Explore Flow from Cursor** from the editor context menu or the Command Palette.

## What the map can trace

| Source | Available connections |
| --- | --- |
| JavaScript and TypeScript, including JSX and TSX | Local ES module and CommonJS references, resolved function and method calls, constructors, exports, JSX components and event handlers, and supported Express route registrations. |
| Node and frontend package manifests | Literal npm launch scripts and aliases, package mains, CLI binaries, explicit export targets, and common Vite and Create React App launches. Nested packages are indexed separately. |
| Python and Terraform | Python module and function entry points, local Python calls, FastAPI routes, and supported Google Cloud Pub/Sub, Cloud Run, and BigQuery connections. This analyzer needs Python 3.9+ on the extension host. |
| Containerized Python backends | Literal Dockerfile launches for Uvicorn, Python modules, and AWS Lambda Python handlers. FastAPI router mounts supply the full request paths. Same-origin JavaScript fetch calls and local wrappers that forward a URL can link to a unique matching mounted route. |
| Other source languages | The extension reads document symbols and outgoing calls from the installed VS Code language providers. An outline-only provider gives file and declaration navigation. With neither feature, you can still open source files from the map. |

JavaScript and TypeScript analysis ships with the extension and works offline without Python or an npm install in the project. The bundled analyzers read saved source and configuration. They do not run project scripts. Other languages use the providers enabled in your VS Code environment.

A call, a callback registration, a module import, and a file that defines a symbol are labeled separately. The graph shows paths the source supports. Runtime-only dispatch and service links that no analyzer or provider can resolve can be absent. Mixed projects share one entry selector. A cross-language call needs evidence that connects its two sides.

Dependencies, build products, binary files, and oversized files are excluded. Scans are bounded. Check **scan notes** for partial coverage. Saving a source file refreshes an open map. Use **Flow Explorer: Refresh Flow Map** after external edits or renames.

The Diagram view uses the bundled Archify 3.4.0 architecture renderer. Flow Explorer builds its input from the local analyzer and editor-provider graph. Layout runs in a local worker and requires no LLM, account, API key, or separately installed skill. Each diagram shows up to 12 distinct nodes and one path per visible source–destination pair. **More connections** opens **Overview** when the diagram has been condensed. Renderer licenses and attribution ship in `vendor/archify/`.

## Develop locally

Open this extension's folder in desktop VS Code and press **F5**. In the Extension Development Host, open the project you want to inspect. Run the local analyzer regression suite with `npm test` using Node 20 or later.

The bundled TypeScript compiler is version 6.0.3. Its license and third-party notices are included in `vendor/typescript/`.
