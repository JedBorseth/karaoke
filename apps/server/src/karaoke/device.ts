import { Array as Arr, Option, Order, Schema } from "effect"

/*
 * Where the separation model runs: an NVIDIA GPU through ONNX Runtime's
 * CUDA execution provider, or the CPU. `KARAOKE_DEVICE` picks it: `auto`
 * (the default) takes the GPU with the most memory, if it has enough,
 * `cpu` never uses a GPU, and `cuda:<n>` names one (numbered as
 * `nvidia-smi` lists them). The runner falls back to the CPU on its own if
 * the GPU can't run the model after all (no CUDA libraries, out of memory).
 */

/** The model's peak on a GPU is about 2.5 GB; a 3 GB card runs out. */
export const MIN_GPU_MIB = 4096

export const Device = Schema.Union([
  Schema.TaggedStruct("Cpu", {}),
  Schema.TaggedStruct("Cuda", { deviceId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })
])
export type Device = typeof Device.Type

export const deviceLabel = (device: Device): string => (device._tag === "Cpu" ? "cpu" : `cuda:${device.deviceId}`)

/** `KARAOKE_DEVICE`: `auto`, `cpu`, `cuda` (the biggest GPU) or `cuda:<n>`. */
export type DeviceSetting = "auto" | "cpu" | "cuda" | Device

export const parseDeviceSetting = (text: string): Option.Option<DeviceSetting> => {
  const value = text.trim().toLowerCase()
  if (value === "auto" || value === "cpu" || value === "cuda") return Option.some(value)
  const match = /^cuda:(\d+)$/.exec(value)
  return match === null ? Option.none() : Option.some({ _tag: "Cuda", deviceId: Number(match[1]) })
}

export interface Gpu {
  readonly index: number
  readonly name: string
  readonly memoryMiB: number
}

/** `nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits` */
export const NVIDIA_SMI_ARGS = ["--query-gpu=index,name,memory.total", "--format=csv,noheader,nounits"] as const

export const parseGpus = (csv: string): ReadonlyArray<Gpu> =>
  Arr.flatMap(csv.split("\n"), (line): ReadonlyArray<Gpu> => {
    const fields = line.split(",").map((field) => field.trim())
    const [index, name, memory] = fields
    if (fields.length !== 3 || index === undefined || name === undefined || memory === undefined) return []
    const gpu = { index: Number(index), name, memoryMiB: Number(memory) }
    return index !== "" && Number.isInteger(gpu.index) && memory !== "" && Number.isFinite(gpu.memoryMiB) ? [gpu] : []
  })

/** The device a setting means on a box with these GPUs. */
export const pickDevice = (setting: DeviceSetting, gpus: ReadonlyArray<Gpu>, minMiB: number = MIN_GPU_MIB): Device => {
  if (setting === "cpu") return { _tag: "Cpu" }
  if (typeof setting === "object") return setting
  const biggest = Arr.last(
    Arr.sort(
      gpus,
      Order.mapInput(Order.Number, (gpu: Gpu) => gpu.memoryMiB)
    )
  )
  return Option.match(biggest, {
    onNone: (): Device => ({ _tag: "Cpu" }),
    onSome: (gpu): Device =>
      setting === "cuda" || gpu.memoryMiB >= minMiB ? { _tag: "Cuda", deviceId: gpu.index } : { _tag: "Cpu" }
  })
}
