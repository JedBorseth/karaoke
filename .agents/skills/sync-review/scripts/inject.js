// Runs in the TV page before the app (record.mjs injects it). Four jobs:
// 1. A fake singer: getUserMedia answers with the song's separated vocals,
//    started in step with the backing track whenever the TV starts it.
// 2. A tap on everything any AudioContext sends to the speakers, mixed and
//    recorded with MediaRecorder; chunks go to the driver.
// 3. A sync marker (white flash + beep) when recording starts.
// 4. A log of when each lyric word lights up (`data-sung="now"`) against
//    when the song started, for the review's display-sync check.
;(() => {
  const cfg = window.__recConfig
  try {
    localStorage.setItem("karaoke.mics.monitoring.v1", "on")
  } catch {}

  const OrigCtx = window.AudioContext
  const origConnect = AudioNode.prototype.connect
  const taps = new Map()
  let recCtx
  let recDest

  const ensureRec = () => {
    if (recCtx) return
    recCtx = new OrigCtx({ sampleRate: 48000 })
    recDest = recCtx.createMediaStreamDestination()
    recDest.channelCount = 2
  }
  const addToMix = (stream) => {
    ensureRec()
    const src = recCtx.createMediaStreamSource(stream)
    origConnect.call(src, recDest)
  }

  AudioNode.prototype.connect = function (dest, ...rest) {
    const out = origConnect.call(this, dest, ...rest)
    if (dest instanceof AudioDestinationNode && this.context !== recCtx) {
      const ctx = this.context
      let tap = taps.get(ctx)
      if (!tap) {
        tap = ctx.createMediaStreamDestination()
        tap.channelCount = 2
        taps.set(ctx, tap)
        addToMix(tap.stream)
      }
      origConnect.call(this, tap)
    }
    return out
  }

  // ---- fake singer ----
  let singerCtx
  let singerDest
  let vocals
  let singerNode
  const loadVocals = async () => {
    singerCtx = new OrigCtx({ sampleRate: 48000 })
    singerDest = singerCtx.createMediaStreamDestination()
    singerDest.channelCount = 1
    const res = await fetch(cfg.vocalsUrl)
    const data = await res.arrayBuffer()
    vocals = await singerCtx.decodeAudioData(data)
    window.__singerReady = true
  }
  const singerLoaded = loadVocals().catch((e) => {
    window.__singerError = String(e)
  })

  const stopSinger = () => {
    if (singerNode) {
      try {
        singerNode.stop()
      } catch {}
      singerNode.disconnect()
      singerNode = undefined
    }
  }
  const origStart = AudioBufferSourceNode.prototype.start
  const origStop = AudioBufferSourceNode.prototype.stop
  AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0, ...rest) {
    const r = origStart.call(this, when, offset, ...rest)
    if (this.buffer && this.buffer.duration > 60 && this.context !== singerCtx && vocals) {
      const delay = Math.max(0, when - this.context.currentTime)
      stopSinger()
      const node = singerCtx.createBufferSource()
      node.buffer = vocals
      const gain = singerCtx.createGain()
      gain.gain.value = cfg.singerGain ?? 1
      origConnect.call(node, gain)
      origConnect.call(gain, singerDest)
      origStart.call(node, singerCtx.currentTime + delay + (cfg.singerLagSeconds ?? 0), offset)
      singerNode = node
      this.__isSong = true
      window.__songStarts = (window.__songStarts ?? 0) + 1
      // Where song time 0 falls on performance.now(), as scheduled (headless output latency is ~0).
      const startsIn = Math.max(0, when - this.context.currentTime)
      window.__songZero = {
        perf: performance.now() + 1000 * (startsIn - offset),
        // Song time 0 on the TV's AudioContext clock.
        contextTime: this.context.currentTime + startsIn - offset,
        timeOrigin: performance.timeOrigin,
        outputLatency: this.context.outputLatency ?? 0,
        baseLatency: this.context.baseLatency ?? 0
      }
      window.__words = []
      // What the TV's clock reads from: getOutputTimestamp() against currentTime, every 500 ms.
      const ctx = this.context
      window.__clock = []
      clearInterval(window.__clockTimer)
      window.__clockTimer = setInterval(() => {
        const stamp = ctx.getOutputTimestamp()
        window.__clock.push({
          perf: performance.now(),
          currentTime: ctx.currentTime,
          stampContext: stamp.contextTime,
          stampPerf: stamp.performanceTime
        })
      }, 500)
      console.log(`[rec] song started at offset ${offset.toFixed(2)}s, singer in ${delay.toFixed(3)}s`)
    }
    return r
  }
  AudioBufferSourceNode.prototype.stop = function (...args) {
    if (this.__isSong) stopSinger()
    return origStop.apply(this, args)
  }

  const md = navigator.mediaDevices
  md.getUserMedia = async (constraints) => {
    if (!constraints?.audio) throw new DOMException("no video here", "NotFoundError")
    await singerLoaded
    if (singerCtx.state === "suspended") await singerCtx.resume()
    console.log("[rec] getUserMedia -> singer")
    return singerDest.stream.clone()
  }
  md.enumerateDevices = async () => [
    { deviceId: "singer", kind: "audioinput", label: "Simulated singer", groupId: "g", toJSON() {} }
  ]

  // ---- lyric words lighting up ----
  window.__words = []
  new MutationObserver((records) => {
    const now = performance.now()
    for (const record of records) {
      const el = record.target
      if (!(el instanceof HTMLElement) || el.dataset.sung !== "now" || record.oldValue === "now") continue
      const all = Array.from(document.querySelectorAll("[data-word]"))
      window.__words.push({ perf: now, index: all.indexOf(el), text: el.textContent })
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-sung"], attributeOldValue: true })

  // ---- recording ----
  window.__startRec = async () => {
    ensureRec()
    if (recCtx.state === "suspended") await recCtx.resume()
    const rec = new MediaRecorder(recDest.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 256000 })
    rec.ondataavailable = async (e) => {
      if (e.data.size === 0) return
      const buf = new Uint8Array(await e.data.arrayBuffer())
      let s = ""
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000))
      await window.__saveChunk(btoa(s))
    }
    rec.start(1000)
    window.__recorder = rec
    // Sync marker: white flash on screen, beep into the recording only.
    await new Promise((r) => setTimeout(r, 1500))
    const flash = document.createElement("div")
    flash.style.cssText = "position:fixed;inset:0;background:#fff;z-index:2147483647"
    document.body.appendChild(flash)
    const osc = recCtx.createOscillator()
    osc.frequency.value = 1000
    const g = recCtx.createGain()
    g.gain.value = 0.5
    origConnect.call(osc, g)
    origConnect.call(g, recDest)
    osc.start()
    await new Promise((r) => setTimeout(r, 400))
    osc.stop()
    flash.remove()
  }
  window.__stopRec = () =>
    new Promise((resolve) => {
      const rec = window.__recorder
      rec.onstop = () => setTimeout(resolve, 500)
      rec.stop()
    })
})()
