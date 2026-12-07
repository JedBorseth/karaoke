/*
 * Makes sure onnxruntime-node has its CUDA execution provider, for vocal
 * separation on an NVIDIA GPU. Runs after `pnpm install` (the root
 * `postinstall`), and can be run by hand from the repository root:
 *
 *   node apps/server/scripts/onnxruntime-cuda.ts
 *
 * It does nothing off Linux x64 (onnxruntime-node has no CUDA build
 * there), with `ONNXRUNTIME_NODE_INSTALL=skip` (as CI installs), or when
 * the provider is already there. Otherwise it runs onnxruntime-node's own
 * install script to download it (about 300 MB from NuGet). A failed
 * download doesn't fail the install: separation then runs on the CPU, and
 * the server says so when it starts.
 */

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import * as NodePath from "node:path"
import { Option } from "effect"
import { cudaProviderPath, hasCudaBuild, onnxRuntimeFolder } from "../src/karaoke/cudaProvider.ts"

const skipped = [process.env.ONNXRUNTIME_NODE_INSTALL, process.env.npm_config_onnxruntime_node_install].includes("skip")

const main = (): number => {
  if (!hasCudaBuild() || skipped) return 0
  const folder = onnxRuntimeFolder()
  if (Option.isNone(folder)) {
    console.warn("onnxruntime-node isn't installed; skipping its CUDA execution provider")
    return 0
  }
  if (existsSync(cudaProviderPath(folder.value))) return 0

  console.log("onnxruntime-node has no CUDA execution provider (pnpm restored it without one); downloading it…")
  const result = spawnSync(process.execPath, [NodePath.join(folder.value, "script", "install.js")], {
    cwd: folder.value,
    stdio: "inherit",
    env: { ...process.env, ONNXRUNTIME_NODE_INSTALL: "cuda12" }
  })
  if (result.status === 0 && existsSync(cudaProviderPath(folder.value))) {
    console.log("Installed onnxruntime-node's CUDA execution provider")
  } else {
    console.warn(
      "Couldn't download onnxruntime-node's CUDA execution provider; vocal separation will run on the CPU. " +
        "Run `node apps/server/scripts/onnxruntime-cuda.ts` to try again."
    )
  }
  return 0
}

process.exitCode = main()
