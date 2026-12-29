const BRIDGE = "http://127.0.0.1:47821";
const tabState = new Map();
const SAVED_KEYS = ["outputLabel", "outputShort", "mirrorLabel", "mirrorShort", "volume", "muted"];

// Tarayıcı arka plan betiğini istediği an kapatabilir; seçimler oturum boyunca saklanır
const ready = chrome.storage.session.get("sesyolTabs").then(({ sesyolTabs }) => {
  for (const [id, saved] of Object.entries(sesyolTabs || {})) {
    Object.assign(getOrInitState(id), saved);
  }
});

function savedPart(st) {
  return Object.fromEntries(SAVED_KEYS.map((k) => [k, st[k]]));
}

function persist() {
  const sesyolTabs = {};
  for (const [id, st] of tabState) sesyolTabs[id] = savedPart(st);
  return chrome.storage.session.set({ sesyolTabs });
}

function detectBrowserName() {
  const ua = navigator.userAgent;
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("OPR/")) return "Opera";
  if (ua.includes("Brave")) return "Brave";
  if (ua.includes("Vivaldi")) return "Vivaldi";
  if (ua.includes("Firefox/")) return "Firefox";
  return "Chrome";
}

function getDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function getOrInitState(tabId) {
  const key = String(tabId);
  if (!tabState.has(key)) {
    tabState.set(key, {
      outputLabel: null,
      outputShort: null,
      mirrorLabel: null,
      mirrorShort: null,
      volume: 1.0,
      muted: false,
      labelsUnlocked: false,
      outputError: null,
      frameError: null,
      mirrorError: null,
    });
  }
  return tabState.get(key);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  if (tabId == null) return;

  if (msg?.type === "sesyol_hello") {
    ready.then(() => sendResponse(savedPart(getOrInitState(tabId))));
    return true;
  }

  if (msg?.type === "sesyol_tab_status") {
    ready.then(() => {
      const st = getOrInitState(tabId);
      const status = msg.status || {};
      if (sender.frameId === 0) {
        Object.assign(st, status, { frameError: null });
        persist();
      } else if (status.hasMedia) {
        // Reklam çerçeveleri ana sayfanın durumunu ezmesin; yalnızca oynatıcı hatası alınır
        st.frameError = status.outputError ? "Gömülü oynatıcıya bu sayfadan çıkış seçilemiyor" : null;
      }
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  ready.then(() => {
    tabState.delete(String(tabId));
    persist();
  });
});

// Eklenti yüklenirken zaten açık olan sekmeler: sayfayı yenilemeye gerek kalmasın
chrome.runtime.onInstalled.addListener(async () => {
  for (const tab of await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] })) {
    const target = { tabId: tab.id, allFrames: true };
    chrome.scripting
      .executeScript({ target, files: ["page-audio.js"], world: "MAIN" })
      .then(() => chrome.scripting.executeScript({ target, files: ["content.js"] }))
      .catch(() => {});
  }
});

async function queryTabStatus(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "get_status" }, { frameId: 0 });
    if (res) {
      const prev = getOrInitState(tabId);
      Object.assign(prev, res);
      return prev;
    }
  } catch {
    // Content script not injected (chrome://, PDF, etc.)
  }
  return null;
}

async function applyCommand(cmd) {
  const tabId = Number(cmd.tab_id);
  if (!Number.isFinite(tabId)) return;

  const st = getOrInitState(tabId);
  if (cmd.type === "unlock_labels") {
    // Kullanıcının cevabını bekleme; diğer sekmelerin komutları takılmasın
    chrome.tabs.sendMessage(tabId, cmd, { frameId: 0 }).catch(() => {});
    return;
  }
  if (cmd.type === "set_output") {
    st.outputLabel = cmd.device_label || null;
    st.outputShort = cmd.device_short || null;
  } else if (cmd.type === "set_mirror") {
    st.mirrorLabel = cmd.device_label || null;
    st.mirrorShort = cmd.device_short || null;
    st.mirrorError = null;
  } else if (cmd.type === "set_volume") {
    st.volume = cmd.volume;
  } else if (cmd.type === "set_mute") {
    st.muted = cmd.muted;
    await chrome.tabs.update(tabId, { muted: Boolean(cmd.muted) }).catch(() => {});
  }

  persist();

  try {
    await chrome.tabs.sendMessage(tabId, cmd); // sonuç sesyol_tab_status ile gelir
  } catch {
    // Tab may have navigated or doesn't allow scripts
  }
}

async function syncLoop() {
  const browser = detectBrowserName();
  await ready;
  try {
    const allTabs = await chrome.tabs.query({});
    const payloadTabs = [];

    for (const tab of allTabs) {
      if (!tab.id || !tab.url || (!tab.url.startsWith("http://") && !tab.url.startsWith("https://"))) {
        continue;
      }
      const existing = tabState.get(String(tab.id));
      const isInteresting =
        tab.audible ||
        tab.active ||
        existing?.outputLabel ||
        existing?.mirrorLabel ||
        /youtube\.com|twitch\.tv|netflix\.com|spotify\.com|soundcloud\.com|kick\.com|vimeo\.com|disneyplus\.com|primevideo\.com/i.test(tab.url);

      if (!isInteresting) continue;

      const st = existing || (await queryTabStatus(tab.id)) || getOrInitState(tab.id);
      payloadTabs.push({
        id: String(tab.id),
        browser,
        title: tab.title || getDomain(tab.url) || "Sekme",
        url: tab.url,
        domain: getDomain(tab.url),
        audible: Boolean(tab.audible),
        muted: Boolean(tab.mutedInfo?.muted || st.muted),
        volume: typeof st.volume === "number" ? st.volume : 1.0,
        output_label: st.outputLabel || null,
        mirror_label: st.mirrorLabel || null,
        labels_unlocked: Boolean(st.labelsUnlocked),
        // Masaüstü uygulamasında tek hata alanı var
        mirror_error: st.outputError || st.frameError || st.mirrorError || null,
      });
    }

    const resp = await fetch(`${BRIDGE}/tabs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tabs: payloadTabs }),
    });

    if (!resp.ok) return;
    const data = await resp.json();
    if (Array.isArray(data.devices)) {
      await chrome.storage.local.set({ sesyolDevices: data.devices, sesyolConnected: true });
    }
    if (Array.isArray(data.commands)) {
      for (const cmd of data.commands) {
        await applyCommand(cmd);
      }
    }
  } catch {
    await chrome.storage.local.set({ sesyolConnected: false });
  }
}

setInterval(syncLoop, 900);
syncLoop();
