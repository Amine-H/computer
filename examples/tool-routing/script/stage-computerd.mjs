#!/usr/bin/env node
// Stage the linux-x64 computerd binary into ./build/ so the Dockerfile
// can COPY it into the image. The binary embeds the fuse-native addon
// and libfuse, so the container runtime needs no extra node toolchain
// for the daemon itself. node + npm are still installed separately in
// the image for the npm-install tool.
//
// Building from source keeps the daemon in lockstep with the code the
// DO runs. The published GHCR images predate the RPC_CLIENT_SECRET auth
// handshake the current Workspace requires; pulling one of them makes
// the container backend refuse to connect.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const exampleRoot = resolve(here, "..");
const repoRoot = resolve(exampleRoot, "../..");
const artifact = resolve(repoRoot, "artifacts/computerd/computerd-linux-x64");
const target = resolve(exampleRoot, "build/computerd-linux-x64");

execFileSync("npm", ["run", "build:bin", "--workspace", "@cloudflare/computerd"], {
  cwd: repoRoot,
  stdio: "inherit",
});

mkdirSync(dirname(target), { recursive: true });
rmSync(target, { force: true });
copyFileSync(artifact, target);
console.log(`staged ${target}`);
