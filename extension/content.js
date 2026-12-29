(() => {
  // Eklenti yenilenince eski kopya sayfada öksüz kalır; yalnızca yaşayan kopya sayılır
  const isAlive = () => Boolean(globalThis.chrome?.runtime?.id);
  if (window.__sesyolAlive?.()) return;
  window.__sesyolAlive = isAlive;

  const isTopFrame = window === window.top;

  const state = {
    outputLabel: null,
    outputShort: null,
    mirrorLabel: null,
    mirrorShort: null,
    volume: 1.0,
    muted: false,
    labelsUnlocked: false,
    outputError: null,
    mirrorError: null,
  };
  let routed = false; // SesYol bu sayfanın çıkışını en az bir kez değiştirdi mi?

  // Track Web Audio mirroring graphs per media element
  const mirrorGraphs = new WeakMap();
  const NativeAudioContext = window.AudioContext || window.webkitAudioContext;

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

  // Chrome USB cihazlarının sonuna "(0951:16a4)" gibi bir kimlik ekler; Windows eklemez
  function cleanLabel(label) {
    return norm((label || "").replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, ""));
  }

  // Yanlış kulaklığa vermektense hiç eşleştirme: her adımda tek aday kalmalı.
  function matchDevice(outputs, label, shortName) {
    // "default" ve "communications" gerçek cihaz değil, başka bir cihazın takma adıdır
    const real = outputs.filter(
      (d) => d.label && d.deviceId !== "default" && d.deviceId !== "communications"
    );
    const full = cleanLabel(label);
    const short = cleanLabel(shortName);
    const steps = [
      (name) => full && name === full,
      (name) => full.length >= 4 && (name.includes(full) || full.includes(name)),
      (name) => short.length >= 3 && name.includes(short),
    ];
    for (const step of steps) {
      const hits = real.filter((d) => step(cleanLabel(d.label)));
      if (hits.length === 1) return hits[0];
    }
    return null;
  }

  // "" = sistem varsayılanı, null = istenen cihaz bulunamadı
  async function resolveSinkId(label, shortName) {
    if (!label && !shortName) return "";
    return matchDevice(await listOutputDevices(), label, shortName)?.deviceId ?? null;
  }

  const ERR_LOCKED = "İzin gerekli: bu sekmeyi açıp mikrofon sorusuna İzin ver deyin";
  const ERR_DENIED = "Site izni kapalı: adres çubuğundaki simgeden Mikrofon iznini açın";
  const ERR_NO_MIC = "Mikrofon bulunamadı; tarayıcı kulaklık seçimi için mikrofon izni istiyor";
  const ERR_MISSING = "Bu kulaklık tarayıcıda bulunamadı (bağlı mı?)";
  let accessError = ERR_LOCKED;

  function missingDeviceError() {
    return state.labelsUnlocked ? ERR_MISSING : accessError;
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
    if (!el || !isAlive()) return;
    el.volume = Math.max(0, Math.min(1, state.volume));
    el.muted = state.muted;

    const primarySink = await resolveSinkId(state.outputLabel, state.outputShort);
    if (routed && primarySink !== null && typeof el.setSinkId === "function") {
      try {
        if (el.sinkId !== primarySink) {
          await el.setSinkId(primarySink);
        }
      } catch {
        // Element may still be initializing
      }
    }

    if (state.mirrorLabel) {
      const mirrorSink = await resolveSinkId(state.mirrorLabel, state.mirrorShort);
      if (mirrorSink === null) {
        cleanupMirror(el);
        state.mirrorError = missingDeviceError();
      } else if (mirrorSink === el.sinkId) {
        cleanupMirror(el);
        state.mirrorError = "İkinci çıkış birincil çıkışla aynı olamaz";
      } else {
        await applyMirror(el, mirrorSink);
      }
    } else {
      cleanupMirror(el);
      state.mirrorError = null;
    }
  }

  async function applyAll() {
    if (!isAlive()) return;
    if (state.outputLabel) routed = true;
    const sinkId = await resolveSinkId(state.outputLabel, state.outputShort);
    state.outputError = sinkId === null ? missingDeviceError() : null;
    if (routed && sinkId !== null) {
      // AudioContext'ler ve DOM dışı oynatıcılar: page-audio.js
      document.dispatchEvent(new CustomEvent("sesyol:sink", { detail: sinkId }));
    }
    for (const el of document.querySelectorAll("video, audio")) {
      await applyToElement(el);
    }
  }

  async function unlockLabels() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) {
        track.stop();
      }
      accessError = ERR_LOCKED;
      await applyAll();
      return { ok: true, labelsUnlocked: state.labelsUnlocked };
    } catch (err) {
      accessError = err?.name === "NotFoundError" ? ERR_NO_MIC : ERR_DENIED;
      await applyAll();
      return { ok: false, error: err?.name || "permission_denied" };
    }
  }

  // Kullanıcı bir kulaklık seçti ama site cihaz adlarını göremiyor: izni hemen iste.
  // Beklemeden döner; yoksa cevaplanmayan soru diğer sekmenin komutunu da tutar.
  let asking = false;
  function askIfLocked() {
    const wanted = state.outputLabel || state.mirrorLabel;
    if (!wanted || state.labelsUnlocked || !isTopFrame || asking) return;
    asking = true;
    unlockLabels().finally(() => {
      asking = false;
      report();
    });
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

  function getStatus() {
    return {
      ...state,
      hasMedia: document.querySelectorAll("video, audio").length > 0,
    };
  }

  function report() {
    if (!isAlive()) return;
    chrome.runtime.sendMessage({ type: "sesyol_tab_status", status: getStatus() }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === "set_output") {
      state.outputLabel = msg.device_label || null;
      state.outputShort = msg.device_short || null;
      applyAll().then(() => {
        report();
        sendResponse({ ok: true });
        askIfLocked();
      });
      return true;
    }

    if (msg.type === "set_mirror") {
      state.mirrorLabel = msg.device_label || null;
      state.mirrorShort = msg.device_short || null;
      applyAll().then(() => {
        report();
        sendResponse({ ok: true });
        askIfLocked();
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
      listOutputDevices().then(() => sendResponse(getStatus()));
      return true;
    }
  });

  async function start() {
    // Sayfa yenilendiyse veya sekmede başka sayfaya geçildiyse seçim arka planda durur
    const saved = await chrome.runtime.sendMessage({ type: "sesyol_hello" }).catch(() => null);
    Object.assign(state, saved || {});
    await applyAll();
    observeMedia();
    report();

    // İzin sonradan verilirse veya kulaklık sonradan bağlanırsa yeniden uygula
    const reapply = () => applyAll().then(report);
    navigator.mediaDevices?.addEventListener("devicechange", reapply);
    navigator.permissions
      ?.query({ name: "microphone" })
      .then((p) => p.addEventListener("change", reapply))
      .catch(() => {});
  }
  start();
})();
