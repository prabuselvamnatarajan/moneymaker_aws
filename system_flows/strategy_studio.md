# Strategy Studio: SDK, compile and versions

User strategies are TypeScript written in the app. This file covers how code
is stored, checked and published. Running it (sandbox runner, gateway) is
phase 3 of the plan: https://claude.ai/artifact/WQiAn7f6AWvR3v4mSh3nMx

## Pieces

| Piece | Where |
| --- | --- |
| SDK types, runtime helpers, locked template | `shared/strategy-sdk/` (copied into the BackTestApp image as `/app/strategy-sdk` by `build_backtestapp` in `scripts/copy_shared.sh`) |
| Compiler (parse, rules, requirements, type-check, emit) | `BackTest/BackTestApp/src/services/strategyCompiler/` |
| Drafts, versions, source access | `BackTest/BackTestApp/src/services/strategyCode.js` |
| Collections | `strategy_drafts`, `strategy_versions` (immutable) |

## Storage

The server stores only the six editable regions (`helpers`, `requirements`,
`onInit`, `onCandleClose`, `onTick`, `onOrderUpdate`). The locked text comes
from `template.js` and is joined in by the server on every compile, so a
client can never change it. A draft keeps its last 20 saves.

## Compile pipeline (one worker thread per job slot)

1. Region shape: known region names, strings, no NUL, total size under
   `max_source_kb`.
2. Each region parses on its own inside a wrapper (module, object literal or
   function body). A region that closes its block early is `region-escape`.
3. Static rules (`rules.js`): no imports or exports, no `eval`/`Function`/
   `globalThis`/`process`/`Reflect`/`Proxy`/`WebAssembly`/prototype names,
   timers, network, `Promise`/async/generators, `with`, `debugger`,
   `import.meta`, clock reads and `Math.random`. Constant string keys
   (`x['constr' + 'uctor']`) and unicode escapes are folded first. Dynamic
   keys are left to the sandbox, which is the real boundary.
4. Requirements must be literal values; they are checked against the admin
   limits (`platform_settings`) and returned with defaults filled in.
5. Type-check against the SDK with `strict`, ES2022 lib only (no DOM, no
   Node types). The compiler host serves only the strategy, the SDK types and
   TypeScript's lib files.
6. Emit ES2022 JavaScript; `source_hash` and `compiled_hash` are SHA-256.

Workers run with `env: {}`, a 256 MB heap cap and a 5 s limit per job; a
worker over the limit is terminated and replaced. The queue is bounded
(busy → 503) and each user gets 20 compiles a minute (429).

TypeScript is pinned to 6.0.3: 7.x is the native compiler and has no
in-process JS API.

## API (all under `/api/strategies`, authenticated)

| Call | Who |
| --- | --- |
| `GET /sdk/template` | any user: locked text, defaults, SDK types for the editor |
| `GET/PUT /:id/draft`, `GET /:id/draft/revisions/:i` | owner |
| `POST /:id/validate` (draft, or `regions` in the body) | owner |
| `POST /:id/versions` `{ release_note }` | owner; 422 with `details.errors` if the draft has problems |
| `GET /:id/versions` | anyone who can view the strategy; never includes code |
| `GET /:id/versions/:n/source` | owner, or anyone when PUBLIC and `share_source`; admins get 404 |

Create an sdk strategy with `POST /api/strategies` and `kind: "sdk"`; its
draft starts from the template defaults.
