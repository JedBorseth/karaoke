import { createRequire } from "node:module"
import * as NodePath from "node:path"
import { Option } from "effect"

/*
 * onnxruntime-node ships its CPU build in the npm package and downloads the
 * CUDA execution provider (Linux x64 only) in its install script. pnpm can
 * skip that download: a package it has built once is restored from its
 * side-effects cache, and a cache entry made with
 * `ONNXRUNTIME_NODE_INSTALL=skip` (as CI installs) has no provider. Without
 * it the model silently runs on the CPU, so the server checks for it at
 * startup and `scripts/onnxruntime-cuda.ts` (run after `pnpm install`)
 * fetches it when it's missing.
 */

export const CUDA_PROVIDER_LIBRARY = "libonnxruntime_providers_cuda.so"

/** Whether onnxruntime-node has a CUDA execution provider for this platform at all. */
export const hasCudaBuild = (platform: string = process.platform, arch: string = process.arch): boolean =>
  platform === "linux" && arch === "x64"

/** onnxruntime-node's package folder, as the server resolves it. */
export const onnxRuntimeFolder = (): Option.Option<string> => {
  try {
    const manifest = createRequire(import.meta.url).resolve("onnxruntime-node/package.json")
    return Option.some(NodePath.dirname(manifest))
  } catch {
    return Option.none()
  }
}

/** Where onnxruntime-node loads the CUDA execution provider from, on Linux x64. */
export const cudaProviderPath = (folder: string): string =>
  NodePath.join(folder, "bin", "napi-v6", "linux", "x64", CUDA_PROVIDER_LIBRARY)

/** The command that installs the provider into a checkout. */
export const CUDA_PROVIDER_FIX = "node apps/server/scripts/onnxruntime-cuda.ts"
