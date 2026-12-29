// Sayfanın kendi dünyasında (MAIN) çalışır. content.js izole dünyada olduğu için
// sayfanın AudioContext'lerini ve DOM'a eklenmemiş oynatıcılarını göremez;
// bu dosya onları izler ve content.js'in seçtiği çıkışa bağlar.
(() => {
  const KEY = Symbol.for("sesyol.pageAudio");
  if (window[KEY]) return;
  Object.defineProperty(window, KEY, { value: true });

  let sinkId = null; // null: SesYol bu sayfada henüz çıkış seçmedi
  const targets = new Set(); // WeakRef<AudioContext | HTMLMediaElement>

  function apply(target) {
    if (sinkId === null || typeof target.setSinkId !== "function") return;
    if (target.sinkId === sinkId || target.state === "closed") return;
    target.setSinkId(sinkId).catch(() => {});
  }

  function track(target) {
    for (const ref of targets) {
      const known = ref.deref();
      if (!known) targets.delete(ref);
      else if (known === target) return;
    }
    targets.add(new WeakRef(target));
    apply(target);
  }

  for (const name of ["AudioContext", "webkitAudioContext"]) {
    const Native = window[name];
    if (!Native) continue;
    window[name] = new Proxy(Native, {
      construct(target, args, newTarget) {
        const ctx = Reflect.construct(target, args, newTarget);
        track(ctx);
        return ctx;
      },
    });
  }

  const nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function play(...args) {
    // Belgedeki normal video/audio etiketlerini content.js yönetir
    if (this.getRootNode() !== document) track(this);
    return nativePlay.apply(this, args);
  };

  document.addEventListener("sesyol:sink", (e) => {
    if (typeof e.detail !== "string") return;
    sinkId = e.detail;
    for (const ref of targets) {
      const target = ref.deref();
      if (target) apply(target);
      else targets.delete(ref);
    }
  });
})();
