(() => {
  if (window.__sesyolInstalled) return;
  window.__sesyolInstalled = true;

  const state = {
    outputLabel: null,
    outputShort: null,
    mirrorLabel: null,
    mirrorShort: null,
    volume: 1.0,
    muted: false,
    labelsUnlocked: false,
    mirrorError: null,
  };

  // Track Web Audio mirroring graphs per media element
  const mirrorGraphs = new WeakMap();
  const knownContexts = new Set();

  // Capture AudioContexts created after page load so Web Audio sites follow setSinkId
  const NativeAudioContext = window.AudioContext || window.webkitAudioContext;
  if (NativeAudioContext && !NativeAudioContext.__sesyolPatched) {
    const Wrapped = function (...args) {
      const ctx = new NativeAudioContext(...args);
      knownContexts.add(ctx);
      applyToAudioContext(ctx);
      return ctx;
    };
    Wrapped.prototype = NativeAudioContext.prototype;
    Object.setPrototypeOf(Wrapped, NativeAudioContext);
    Wrapped.__sesyolPatched = true;
    window.AudioContext = Wrapped;
  }

  function norm(s) {
    return (s || "")
      .toLowerCase()
      .replace(/[()\-_]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  async function listOutputDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return [];
    }
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const outputs = all.filter((d) => d.kind === "audiooutput");
      state.labelsUnlocked = outputs.some((d) => d.label && d.label.trim().length > 0);
      return outputs;
    } catch {
      return [];
    }
  }

  function matchDevice(outputs, label, shortName) {
    if (!label && !shortName) return null;
    const targetFull = norm(label);
    const targetShort = norm(shortName);

    // 1. Exact label match
    let hit = outputs.find((d) => norm(d.label) === targetFull && d.label);
    if (hit) return hit;

    // 2. Substring match on full or short friendly name
    if (targetShort && targetShort.length >= 3) {
      hit = outputs.find((d) => norm(d.label).includes(targetShort));
      if (hit) return hit;
    }
    if (targetFull && targetFull.length >= 4) {
      hit = outputs.find((d) => {
        const dl = norm(d.label);
        return dl && (dl.includes(targetFull) || targetFull.includes(dl));
      });
      if (hit) return hit;
    }

    // 3. Token overlap fallback (helps when Windows/Chrome slightly reformat BT/USB names)
    const targetTokens = new Set(
      (targetShort || targetFull).split(" ").filter((t) => t.length >= 3)
    );
    let best = null;
    let bestScore = 0;
    for (const d of outputs) {
      const dl = norm(d.label);
      if (!dl) continue;
      let score = 0;
      for (const tok of targetTokens) {
        if (dl.includes(tok)) score += 1;
      }
      if (score > bestScore && score >= 1) {
        bestScore = score;
        best = d;
      }
    }
    return best;
  }

  async function resolveSinkId(label, shortName) {
    if (!label && !shortName) return "default";
    const outputs = await listOutputDevices();
    if (!outputs.length) return "default";
    const found = matchDevice(outputs, label, shortName);
    return found ? found.deviceId : null;
  }

  async function applyToAudioContext(ctx) {
    if (!ctx || typeof ctx.setSinkId !== "function") return;
    const sinkId = await resolveSinkId(state.outputLabel, state.outputShort);
    if (sinkId === null) return;
    try {
      await ctx.setSinkId(sinkId);
    } catch {
      // Ignore sites/states that reject sink change
    }
  }

  function cleanupMirror(el) {
    const graph = mirrorGraphs.get(el);
    if (!graph) return;
    try {
      graph.source?.disconnect();
      graph.mirrorCtx?.close();
    } catch {
      // ignore
    }
    mirrorGraphs.delete(el);
  }

  async function applyMirror(el, mirrorSinkId) {
    if (!mirrorSinkId) {
      cleanupMirror(el);
      state.mirrorError = null;
      return;
    }

    const existing = mirrorGraphs.get(el);
    if (existing && existing.sinkId === mirrorSinkId) {
      if (existing.gain) {
        existing.gain.gain.value = state.muted ? 0 : state.volume;
      }
      return;
    }

    cleanupMirror(el);

    if (typeof el.captureStream !== "function" && typeof el.mozCaptureStream !== "function") {
      state.mirrorError = "Tarayıcı captureStream desteklemiyor";
      return;
    }

    try {
      const stream = el.captureStream ? el.captureStream() : el.mozCaptureStream();
      const audioTracks = stream.getAudioTracks();
      if (!audioTracks || audioTracks.length === 0) {
        // Video might not have loaded audio track yet; retry on next event
        return;
      }

      const Ctx = NativeAudioContext;
      const mirrorCtx = new Ctx();
      if (typeof mirrorCtx.setSinkId !== "function") {
        await mirrorCtx.close();
        state.mirrorError = "AudioContext.setSinkId desteklenmiyor";
        return;
      }

      await mirrorCtx.setSinkId(mirrorSinkId);
      const audioOnlyStream = new MediaStream(audioTracks);
      const source = mirrorCtx.createMediaStreamSource(audioOnlyStream);
      const gain = mirrorCtx.createGain();
      gain.gain.value = state.muted ? 0 : state.volume;
      source.connect(gain);
      gain.connect(mirrorCtx.destination);
      if (mirrorCtx.state === "suspended") {
        mirrorCtx.resume().catch(() => {});
      }

      mirrorGraphs.set(el, { sinkId: mirrorSinkId, mirrorCtx, source, gain });
      state.mirrorError = null;
    } catch (err) {
      // Common on DRM-protected streams (Netflix, Spotify Web, Disney+)
      const msg = String(err?.name || err?.message || "");
      if (msg.includes("SecurityError") || msg.includes("NotSupported")) {
        state.mirrorError = "DRM korumalı içerikte çift çıkış engelli";
      } else {
        state.mirrorError = "Çift çıkış başlatılamadı (sayfaya tıklayıp deneyin)";
      }
    }
  }

  async function applyToElement(el) {
    if (!el) return;
    el.volume = Math.max(0, Math.min(1, state.volume));
    el.muted = state.muted;

    if (typeof el.setSinkId === "function") {
      const primarySink = await resolveSinkId(state.outputLabel, state.outputShort);
      if (primarySink !== null) {
        try {
          if (el.sinkId !== primarySink) {
            await el.setSinkId(primarySink);
          }
        } catch {
          // Element may still be initializing
        }
      }
    }

    if (state.mirrorLabel) {
      const mirrorSink = await resolveSinkId(state.mirrorLabel, state.mirrorShort);
      const effectivePrimary = el.sinkId || "default";
      if (mirrorSink && mirrorSink !== "default" && mirrorSink !== effectivePrimary) {
        await applyMirror(el, mirrorSink);
      } else if (mirrorSink === effectivePrimary) {
        cleanupMirror(el);
        state.mirrorError = "İkinci çıkış birincil çıkışla aynı olamaz";
      }
    } else {
      cleanupMirror(el);
      state.mirrorError = null;
    }
  }

  async function applyAll() {
    const media = document.querySelectorAll("video, audio");
    for (const el of media) {
      await applyToElement(el);
    }
    for (const ctx of knownContexts) {
      await applyToAudioContext(ctx);
    }
  }

  async function unlockLabels() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) {
        track.stop();
      }
      await listOutputDevices();
      await applyAll();
      return { ok: true, labelsUnlocked: state.labelsUnlocked };
    } catch (err) {
      return { ok: false, error: err?.name || "permission_denied" };
    }
  }

  function observeMedia() {
    const observer = new MutationObserver((mutations) => {
      let found = false;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === "VIDEO" || node.tagName === "AUDIO") {
            applyToElement(node);
            found = true;
          } else if (node.querySelectorAll) {
            const inner = node.querySelectorAll("video, audio");
            if (inner.length > 0) {
              inner.forEach((el) => applyToElement(el));
              found = true;
            }
          }
        }
      }
      if (found) report();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    document.addEventListener(
      "play",
      (e) => {
        const target = e.target;
        if (target && (target.tagName === "VIDEO" || target.tagName === "AUDIO")) {
          applyToElement(target);
        }
      },
      true
    );
  }

  function report() {
    chrome.runtime.sendMessage({
      type: "sesyol_tab_status",
      status: {
        outputLabel: state.outputLabel,
        mirrorLabel: state.mirrorLabel,
        volume: state.volume,
        muted: state.muted,
        labelsUnlocked: state.labelsUnlocked,
        mirrorError: state.mirrorError,
      },
    }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === "set_output") {
      state.outputLabel = msg.device_label || null;
      state.outputShort = msg.device_short || null;
      applyAll().then(() => {
        report();
        sendResponse({ ok: true, labelsUnlocked: state.labelsUnlocked });
      });
      return true;
    }

    if (msg.type === "set_mirror") {
      state.mirrorLabel = msg.device_label || null;
      state.mirrorShort = msg.device_short || null;
      applyAll().then(() => {
        report();
        sendResponse({ ok: true, mirrorError: state.mirrorError });
      });
      return true;
    }

    if (msg.type === "set_volume") {
      state.volume = Math.max(0, Math.min(1, Number(msg.volume ?? 1)));
      applyAll().then(() => {
        report();
        sendResponse({ ok: true });
      });
      return true;
    }

    if (msg.type === "set_mute") {
      state.muted = Boolean(msg.muted);
      applyAll().then(() => {
        report();
        sendResponse({ ok: true });
      });
      return true;
    }

    if (msg.type === "unlock_labels") {
      unlockLabels().then((res) => {
        report();
        sendResponse(res);
      });
      return true;
    }

    if (msg.type === "get_status") {
      listOutputDevices().then(() => {
        sendResponse({
          outputLabel: state.outputLabel,
          mirrorLabel: state.mirrorLabel,
          volume: state.volume,
          muted: state.muted,
          labelsUnlocked: state.labelsUnlocked,
          mirrorError: state.mirrorError,
          hasMedia: document.querySelectorAll("video, audio").length > 0,
        });
      });
      return true;
    }
  });

  listOutputDevices().then(() => {
    observeMedia();
    report();
  });
})();
