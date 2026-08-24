// Example Worker + Durable Object that routes tool prompts across two
// execution backends on one Workspace.
//
// The DO registers both backends. `runtime.exec` selects one by id:
//   "worker-javascript"  the isolate (light tools: write, read, ls,
//                        git-clone — all against the durable VFS)
//   "container-shell"    a full container (heavy tools: npm-install)
//
// Both backends see the same tree. An isolate write lands in the DO's
// SQLite; a later container command sees it through the pre-exec push.
// A container npm install lands on the container's FUSE mirror; a later
// isolate read sees it through the post-exec pull.
//
// Wire shape:
//
//   client ─► Worker /prompt { tool, args }
//                │  (DO RPC)
//                ▼
//        ToolRouting DO ──► Workspace
//              ├── WorkerJavaScriptBackend ──► env.LOADER Dynamic Worker
//              └── CloudflareContainerBackend ──► Container ──► computerd
//                                                    │  ws://computer.internal/api
//                                                    └─── capnweb session ◄─┘

import { DurableObject } from "cloudflare:workers";

import {
  type DurableObjectStorageLike,
  getWorkspace,
  type WorkspaceOptions,
  WorkspaceProxy,
  type WorkspaceRuntimeValue,
  withWorkspace,
} from "@cloudflare/computer";
import {
  CloudflareContainerBackend,
  withWorkspaceContainer,
} from "@cloudflare/computer/backends/container";
import { WorkerJavaScriptBackend } from "@cloudflare/computer/backends/worker-javascript";
import { createGitClient } from "@cloudflare/computer/git";

// Re-export so the runtime can build a loopback binding for the
// container egress (ctx.exports.WorkspaceProxy below). The class
// itself lives in @cloudflare/computer; the re-export is what
// puts it in the worker's top-level module graph.
export { WorkspaceProxy };

// ---------------------------------------------------------------
// Durable Object: owns one Workspace with both execution backends.
// ---------------------------------------------------------------
// The container half of the DO. The backend lives here rather than on
// ToolRouting because withWorkspace's options callback needs it while
// constructing the Workspace: base-class fields are initialized by the
// time the callback runs, subclass fields are not.
class ContainerBase extends withWorkspaceContainer(class extends DurableObject<Env> {}) {
  readonly containerBackend = new CloudflareContainerBackend({
    container: () => this,
    workspace: { binding: "ToolRouting", id: this.ctx.id.toString() },
    egress: { mode: "direct" },
  });
}

function workspaceOptions(self: InstanceType<typeof ContainerBase>): WorkspaceOptions {
  const { ctx, env } = self as unknown as { ctx: DurableObjectState; env: Env };
  return {
    storage: ctx.storage as unknown as DurableObjectStorageLike,
    backends: [
      // Registered first, so it is also the default backend. The
      // isolate is the cheap, safe place for lightweight tools.
      new WorkerJavaScriptBackend({
        loader: env.LOADER,
        root: "/workspace",
        access: "read-write",
        // Allow ws:git to perform host-side network requests
        // (clone needs to reach the remote).
        allowGitNetwork: true,
      }),
      self.containerBackend,
    ],
    // ws:git needs a git client on the Workspace to clone into.
    git: createGitClient(),
    defaultGitIdentity: { name: "Tool Router", email: "tools@example.local" },
  };
}

export class ToolRouting extends withWorkspace(ContainerBase, workspaceOptions) {
  override async fetch(request: Request): Promise<Response> {
    return this.containerBackend.handleFetch(request);
  }
}

// ---------------------------------------------------------------
// Tool routing surface.
// ---------------------------------------------------------------

const ISOLATE_BACKEND = "worker-javascript";
const CONTAINER_BACKEND = "container-shell";

// The isolate runs ECMAScript modules. Args travel as the structured
// `input` value; the module source is fixed and never interpolates
// caller strings.
const WRITE_SOURCE = `
import { mkdir, writeFile } from "node:fs/promises";

export default async (input) => {
  const path = String(input.path);
  const content = input.content === undefined ? "" : String(input.content);
  const slash = path.lastIndexOf("/");
  const parent = slash <= 0 ? "/" : path.slice(0, slash);
  await mkdir(parent, { recursive: true });
  await writeFile(path, content, "utf8");
  return { wrote: path, bytes: content.length };
};
`;

const READ_SOURCE = `
import { readFile } from "node:fs/promises";

export default async (input) => {
  return { data: await readFile(String(input.path), "utf8") };
};
`;

const LS_SOURCE = `
import { readdir } from "node:fs/promises";

export default async (input) => {
  const path = input.path ? String(input.path) : "/workspace";
  const entries = await readdir(path, { withFileTypes: true });
  return {
    path,
    entries: entries
      .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
      .sort((a, b) =>
        a.isDirectory === b.isDirectory
          ? a.name.localeCompare(b.name)
          : a.isDirectory
            ? -1
            : 1,
      ),
  };
};
`;

const GIT_CLONE_SOURCE = `
import { clone } from "ws:git";

export default async (input) => {
  const url = String(input.url);
  const base = url.replace(/\\/+$/, "");
  const leaf = base.slice(base.lastIndexOf("/") + 1).replace(/\\.git$/, "");
  const dir = input.dir ? String(input.dir) : \`/workspace/\${leaf || "repo"}\`;
  await clone({ url, dir, depth: input.depth === undefined ? 1 : Number(input.depth) });
  return { cloned: dir };
};
`;

interface ToolArgs {
  [key: string]: WorkspaceRuntimeValue;
}

interface ToolDef {
  backend: typeof ISOLATE_BACKEND | typeof CONTAINER_BACKEND;
  help: string;
  source?: string;
  buildCommand?: (args: ToolArgs) => { command: string; cwd?: string };
}

const TOOLS: Record<string, ToolDef> = {
  write: {
    backend: ISOLATE_BACKEND,
    source: WRITE_SOURCE,
    help: "write a file into the workspace VFS. args: { path, content? }",
  },
  read: {
    backend: ISOLATE_BACKEND,
    source: READ_SOURCE,
    help: "read a file from the workspace VFS. args: { path }",
  },
  ls: {
    backend: ISOLATE_BACKEND,
    source: LS_SOURCE,
    help: "list a directory. args: { path? } (default /workspace)",
  },
  "git-clone": {
    backend: ISOLATE_BACKEND,
    source: GIT_CLONE_SOURCE,
    help: "clone a git repo into the workspace VFS. args: { url, dir?, depth? }",
  },
  "npm-install": {
    backend: CONTAINER_BACKEND,
    buildCommand: (args) => {
      const dir = typeof args.dir === "string" && args.dir.length > 0 ? args.dir : "/workspace";
      const packages = Array.isArray(args.packages)
        ? args.packages.map(String).filter((name) => name.length > 0)
        : typeof args.packages === "string" && args.packages.length > 0
          ? [args.packages]
          : [];
      const command =
        packages.length > 0 ? `npm install ${packages.map(shellQuote).join(" ")}` : "npm install";
      return { command, cwd: dir };
    },
    help: "run npm install in a container. args: { dir?, packages? }",
  },
};

interface PromptRequest {
  tool?: string;
  args?: ToolArgs;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "") {
      return new Response(
        [
          "tool-routing example",
          "",
          "POST /prompt    { tool, args }  run one tool",
          "GET  /tools                     list the tool catalog",
          "GET  /                          this help",
          "",
          ...Object.entries(TOOLS).map(
            ([name, def]) => `  ${name.padEnd(12)} -> ${def.backend}   ${def.help}`,
          ),
          "",
        ].join("\n"),
        { headers: { "content-type": "text/plain" } },
      );
    }

    if (url.pathname === "/tools") {
      return new Response(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(TOOLS).map(([name, def]) => [
              name,
              { backend: def.backend, help: def.help },
            ]),
          ),
        ),
        { headers: { "content-type": "application/json" } },
      );
    }

    if (url.pathname === "/prompt") {
      return handlePrompt(request, env);
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

async function handlePrompt(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  }

  let body: PromptRequest;
  try {
    body = (await request.json()) as PromptRequest;
  } catch {
    return errorJSON(new Error("invalid JSON body"), 400);
  }

  if (typeof body.tool !== "string" || body.tool.length === 0) {
    return errorJSON(new Error("must provide tool"), 400);
  }

  const def = TOOLS[body.tool];
  if (!def) {
    return errorJSON(new Error(`unknown tool ${JSON.stringify(body.tool)}; see /tools`), 404);
  }

  const args = body.args ?? {};
  const name = "demo";
  const stub = env.ToolRouting.get(env.ToolRouting.idFromName(name));
  const ws = await getWorkspace(stub as unknown as Parameters<typeof getWorkspace>[0]);

  try {
    if (def.backend === ISOLATE_BACKEND) {
      const source = def.source;
      if (source === undefined) {
        return errorJSON(new Error(`tool ${body.tool} has no isolate source`), 500);
      }
      const handle = await ws.runtime.exec(source, {
        backend: ISOLATE_BACKEND,
        input: args,
        encoding: "utf8",
      });
      const result = await handle.result();
      return json({ tool: body.tool, backend: def.backend, ...result });
    }

    const buildCommand = def.buildCommand;
    if (buildCommand === undefined) {
      return errorJSON(new Error(`tool ${body.tool} has no container command`), 500);
    }
    const { command, cwd } = buildCommand(args);
    const handle = await ws.runtime.exec(command, {
      backend: CONTAINER_BACKEND,
      cwd,
      encoding: "utf8",
    });
    const result = await handle.result();
    return json({ tool: body.tool, backend: def.backend, ...result });
  } catch (error) {
    return errorJSON(error, 500);
  }
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function errorJSON(error: unknown, status: number): Response {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string }).code;
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-+=:,./@%]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
