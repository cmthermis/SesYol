const BRIDGE = "http://127.0.0.1:47821";
const tabState = new Map();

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
      mirrorLabel: null,
      volume: 1.0,
      muted: false,
      labelsUnlocked: false,
      mirrorError: null,
    });
  }
  return tabState.get(key);
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "sesyol_tab_status" && sender.tab?.id != null) {
    const prev = getOrInitState(sender.tab.id);
    Object.assign(prev, msg.status || {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabState.delete(String(tabId));
});

async function queryTabStatus(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "get_status" });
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
  if (cmd.type === "set_output") {
    st.outputLabel = cmd.device_label || null;
  } else if (cmd.type === "set_mirror") {
    st.mirrorLabel = cmd.device_label || null;
    st.mirrorError = null;
  } else if (cmd.type === "set_volume") {
    st.volume = cmd.volume;
  } else if (cmd.type === "set_mute") {
    st.muted = cmd.muted;
    await chrome.tabs.update(tabId, { muted: Boolean(cmd.muted) }).catch(() => {});
  }

  try {
    const res = await chrome.tabs.sendMessage(tabId, cmd);
    if (res?.labelsUnlocked != null) st.labelsUnlocked = res.labelsUnlocked;
    if (res?.mirrorError !== undefined) st.mirrorError = res.mirrorError;
  } catch {
    // Tab may have navigated or doesn't allow scripts
  }
}

async function syncLoop() {
  const browser = detectBrowserName();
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
        mirror_error: st.mirrorError || null,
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
