import { existsSync } from "node:fs"
import * as NodePath from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Option } from "effect"
import {
  CUDA_PROVIDER_LIBRARY,
  cudaProviderPath,
  hasCudaBuild,
  onnxRuntimeFolder
} from "../src/karaoke/cudaProvider.ts"

describe("cudaProvider", () => {
  it("knows onnxruntime-node has a CUDA build on Linux x64 only", () => {
    assert.isTrue(hasCudaBuild("linux", "x64"))
    assert.isFalse(hasCudaBuild("linux", "arm64"))
    assert.isFalse(hasCudaBuild("darwin", "arm64"))
    assert.isFalse(hasCudaBuild("win32", "x64"))
  })

  it("finds onnxruntime-node and where it loads the CUDA provider from", () => {
    const folder = onnxRuntimeFolder()
    assert.isTrue(Option.isSome(folder))
    if (Option.isNone(folder)) return
    assert.isTrue(existsSync(NodePath.join(folder.value, "package.json")))
    assert.strictEqual(
      cudaProviderPath(folder.value),
      NodePath.join(folder.value, "bin", "napi-v6", "linux", "x64", CUDA_PROVIDER_LIBRARY)
    )
  })
})
