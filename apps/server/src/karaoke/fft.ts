/**
 * An in-place radix-2 complex FFT of `size` (a power of two), forward or
 * inverse (unscaled): `fft(re, im, inverse)` transforms the arrays it is
 * given. The bit reversal and the twiddles are worked out once, here.
 */
export const makeFft = (size: number) => {
  const bits = Math.log2(size)
  if (!Number.isInteger(bits)) throw new RangeError(`The FFT size ${size} is not a power of two`)
  const reverse = new Uint32Array(size)
  for (let i = 0; i < size; i++) {
    let r = 0
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
    reverse[i] = r
  }
  const cos = new Float64Array(size / 2)
  const sin = new Float64Array(size / 2)
  for (let k = 0; k < size / 2; k++) {
    cos[k] = Math.cos((2 * Math.PI * k) / size)
    sin[k] = Math.sin((2 * Math.PI * k) / size)
  }
  return (re: Float64Array, im: Float64Array, inverse: boolean): void => {
    for (let i = 0; i < size; i++) {
      const j = reverse[i] ?? 0
      if (j > i) {
        const r = re[i] ?? 0
        re[i] = re[j] ?? 0
        re[j] = r
        const m = im[i] ?? 0
        im[i] = im[j] ?? 0
        im[j] = m
      }
    }
    const sign = inverse ? 1 : -1
    for (let span = 2; span <= size; span *= 2) {
      const half = span / 2
      const step = size / span
      for (let start = 0; start < size; start += span) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step] ?? 0
          const wi = sign * (sin[k * step] ?? 0)
          const a = start + k
          const b = a + half
          const br = re[b] ?? 0
          const bi = im[b] ?? 0
          const tr = br * wr - bi * wi
          const ti = br * wi + bi * wr
          const ar = re[a] ?? 0
          const ai = im[a] ?? 0
          re[b] = ar - tr
          im[b] = ai - ti
          re[a] = ar + tr
          im[a] = ai + ti
        }
      }
    }
  }
}

/** A periodic Hann window of `size`, as `torch.hann_window`. */
export const hannWindow = (size: number): Float64Array => {
  const window = new Float64Array(size)
  for (let n = 0; n < size; n++) window[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / size)
  return window
}
