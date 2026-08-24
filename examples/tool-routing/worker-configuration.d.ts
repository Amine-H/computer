// Hand-written env shape for the platform Worker. Run
// `wrangler types` to regenerate from wrangler.jsonc when the
// bindings change.

interface Env {
  ToolRouting: DurableObjectNamespace<import("./src/index.js").ToolRouting>;
  LOADER: WorkerLoader;
}
