# tool-routing example

> [!IMPORTANT]
> **PREVIEW ONLY** This package is provided as a preview for feedback only.
> APIs are unstable and the design is subject to change.

A Cloudflare Worker + Durable Object that routes **tool prompts** across
two execution backends on the **same Workspace**:

- **isolate** (`WorkerJavaScriptBackend`) — light, safe tools against the
  durable VFS: `write`, `read`, `ls`, `git-clone`.
- **container** (`CloudflareContainerBackend`) — heavy tools that need a
  real userland: `npm-install`.

The router is a plain table. Each tool names a backend; the Worker calls
`workspace.runtime.exec` with that backend's id. No LLM is involved — the
point is the routing decision, not the prompt parser.

## Architecture

```
client ─► Worker /prompt { tool, args }
             │  (DO RPC calls)
             ▼
   DO (ToolRouting) ──► Workspace
         ├── WorkerJavaScriptBackend ──► env.LOADER Dynamic Worker
         │                                   (module evaluates tool)
         │                                   │
         │                                   ▼
         │                          durable VFS (DO SQLite)
         │
         └── CloudflareContainerBackend ──► Container ──► computerd (:8080)
                                               │
                                               │  ws://computer.internal/api
                                               └─── capnweb session ◄─┘
```

1. The DO registers both backends. `WorkerJavaScriptBackend` is first, so
   it is also the default backend.
2. Each tool maps to one backend id. `runtime.exec` selects the backend
   by id: `worker-javascript` or `container-shell`.
3. Isolate tools run as ECMAScript modules in a Dynamic Worker. Args
   travel as the structured `input` value; the module source is fixed.
   Filesystem access (`node:fs/promises`) and git (`ws:git`) are
   host-backed, so they write to the same durable VFS the DO owns.
4. Container tools run as shell commands in a full Linux container with
   `computerd` mounted at `/workspace` over FUSE.
5. Both sides see one tree. An isolate write is pushed to the container
   before the next exec; a container write is pulled back to the DO
   after exec.

## Tools

| Tool | Backend | Args | Returns |
| --- | --- | --- | --- |
| `write` | isolate | `{ path, content? }` | `{ wrote, bytes }` |
| `read` | isolate | `{ path }` | `{ data }` |
| `ls` | isolate | `{ path? }` (default `/workspace`) | `{ path, entries }` |
| `git-clone` | isolate | `{ url, dir?, depth? }` | `{ cloned }` |
| `npm-install` | container | `{ dir?, packages? }` | shell result |

`git-clone` needs network git, so the backend is constructed with
`allowGitNetwork: true`, and the Workspace is given a git client via
`createGitClient()` (from `@cloudflare/computer/git`). Without the git
client, `ws:git` throws "Workspace git is not configured".

## HTTP surface

```
GET  /tools                     list the tool catalog as JSON
POST /prompt                    { tool, args } → run one tool
GET  /                          plain-text help
```

`POST /prompt` returns `{ tool, backend, exitCode, stdout, stderr, value }`.
The `backend` field shows which side handled the tool.

## Run it locally

Requires Docker. The `predev` / `predeploy` hooks build the `computerd`
binary from source (`npm run build:bin --workspace @cloudflare/computerd`)
and stage it into `./build/` for the Dockerfile. This keeps the daemon in
lockstep with the Workspace code: the published GHCR images predate the
`RPC_CLIENT_SECRET` auth handshake the current DO requires, and the
container backend refuses an image that does not enforce it.

```sh
npm run dev --workspace @example/computer-tool-routing
```

The dev server binds `8787` unless another local server holds it (wrangler
then picks the next free port — check the "Ready on" line in the output).

Smoke test:

```sh
# List the catalog.
curl http://127.0.0.1:8787/tools

# Isolate: write a file into the VFS.
curl -X POST http://127.0.0.1:8787/prompt \
  -H 'content-type: application/json' \
  -d '{"tool":"write","args":{"path":"/workspace/notes/todo.md","content":"- ship it\n"}}'

# Isolate: read it back.
curl -X POST http://127.0.0.1:8787/prompt \
  -H 'content-type: application/json' \
  -d '{"tool":"read","args":{"path":"/workspace/notes/todo.md"}}'

# Isolate: list the tree.
curl -X POST http://127.0.0.1:8787/prompt \
  -H 'content-type: application/json' \
  -d '{"tool":"ls","args":{"path":"/workspace"}}'

# Isolate: clone a repo into the VFS (network git).
curl -X POST http://127.0.0.1:8787/prompt \
  -H 'content-type: application/json' \
  -d '{"tool":"git-clone","args":{"url":"https://github.com/cloudflare/workers-sdk"}}'

# Isolate: write a package.json, then container: npm install it.
curl -X POST http://127.0.0.1:8787/prompt \
  -H 'content-type: application/json' \
  -d '{"tool":"write","args":{"path":"/workspace/project/package.json","content":"{\"name\":\"probe\",\"version\":\"1.0.0\",\"dependencies\":{\"is-odd\":\"^3.0.1\"}}"}}'

curl -X POST http://127.0.0.1:8787/prompt \
  -H 'content-type: application/json' \
  -d '{"tool":"npm-install","args":{"dir":"/workspace/project"}}'

# Isolate: confirm the container's npm install landed in the shared tree.
curl -X POST http://127.0.0.1:8787/prompt \
  -H 'content-type: application/json' \
  -d '{"tool":"ls","args":{"path":"/workspace/project"}}'
```

The last two calls show the cross-backend handoff: the container's
`npm install` writes `node_modules` into the FUSE mirror, and the isolate
immediately lists it from the DO's store.

## Layout

```
examples/tool-routing/
  Dockerfile                debian + libfuse + node/npm + staged computerd
  script/stage-computerd.mjs  predev/predeploy: build + stage the daemon
  wrangler.jsonc            Worker + DO + Container + worker_loaders bindings
  src/index.ts              Worker handler, DO (ToolRouting), tool router
```

## Known limitations

- **Container connect under `wrangler dev` depends on local Docker
  networking.** The container backend routes `computer.internal` back to
  the DO through the platform's outbound interception. On the real
  Cloudflare platform that is provided for you; under local `wrangler dev`
  it rides on the workerd `proxy-everything` sidecar, and on some hosts
  the container cannot reach the workerd endpoint through the Docker
  bridge. The `npm-install` tool then fails at
  `stage=connect` with a readiness-probe timeout. The isolate tools are
  unaffected. If this bites you, verify the container leg on Cloudflare
  Containers (deploy) or debug the Docker network.
- **Prompts are structured.** `{ tool, args }` selects the tool
  directly. Free-form natural-language routing needs an agent on top.
- **Exec is run-and-collect.** The handler awaits `handle.result()` and
  emits one JSON response.
- **One execution at a time by default.** The isolate backend admits a
  single execution per workspace unless configured otherwise.
- **npm install is slow over FUSE.** It works, but the mount sits behind
  a userspace filesystem; big installs are not fast.
