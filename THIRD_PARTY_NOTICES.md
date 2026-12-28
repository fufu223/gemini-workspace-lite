# Third-Party Notices

**Gemini Workspace Lite** is distributed under the [MIT License](LICENSE). It incorporates code and design ideas derived from the following open-source projects, each remaining subject to its original license terms:

## Derived / Upstream Source Projects

### 1. `cunninghamcard-bit/gemini-workspace`
- **License**: MIT License
- **Usage**: Core MCP OAuth 2.1 provider/store, SQLite client, Streamable HTTP bridge, command runner, and schema cleaning utilities adapted for Windows single-process multi-workspace hosting.

### 2. `INK-Q/agy-fast`
- **License**: MIT License
- **Location**: `src/engine/agy-fast/` (preserves original [`LICENSE`](src/engine/agy-fast/LICENSE) and [`UPSTREAM_COMMIT`](src/engine/agy-fast/UPSTREAM_COMMIT))
- **Usage**: Fast batched search, slice reading, fuzzy editing, and check-runner tool implementations.

### 3. `@waishnav/devspace`
- **License**: MIT License
- **Usage**: Original upstream design patterns referenced by `gemini-workspace` (including legacy scope alias compatibility).

## Key Runtime Dependencies

- [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) — MIT
- [`express`](https://www.npmjs.com/package/express) — MIT
- [`jsonc-parser`](https://www.npmjs.com/package/jsonc-parser) — MIT
- [`semver`](https://www.npmjs.com/package/semver) — ISC
- [`zod`](https://www.npmjs.com/package/zod) — MIT

All dependency licenses remain installed under `node_modules/` when building locally.
