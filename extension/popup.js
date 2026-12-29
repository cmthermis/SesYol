async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function populateSelect(el, devices, selectedLabel, emptyText) {
  el.innerHTML = "";
  const def = document.createElement("option");
  def.value = "";
  def.textContent = emptyText;
  el.appendChild(def);

  for (const d of devices) {
    const opt = document.createElement("option");
    opt.value = d.name;
    opt.dataset.short = d.short_name || d.name;
    opt.textContent = d.short_name ? `${d.short_name}` : d.name;
    if (selectedLabel && (d.name === selectedLabel || d.short_name === selectedLabel)) {
      opt.selected = true;
    }
    el.appendChild(opt);
  }
}

async function init() {
  const dot = document.getElementById("dot");
  const conn = document.getElementById("conn");
  const unlockBox = document.getElementById("unlock-box");
  const unlockBtn = document.getElementById("unlock-btn");
  const primary = document.getElementById("primary");
  const mirror = document.getElementById("mirror");
  const errEl = document.getElementById("err");

  const stored = await chrome.storage.local.get(["sesyolDevices", "sesyolConnected"]);
  const devices = Array.isArray(stored.sesyolDevices) ? stored.sesyolDevices : [];
  if (stored.sesyolConnected) {
    dot.classList.add("on");
    conn.textContent = "Bağlı";
  } else {
    conn.textContent = "Uygulama kapalı";
  }

  const tab = await getActiveTab();
  if (!tab || !tab.id) return;

  let status = {};
  try {
    status = (await chrome.tabs.sendMessage(tab.id, { type: "get_status" }, { frameId: 0 })) || {};
  } catch {
    errEl.style.display = "block";
    errEl.textContent = "Bu sekmeye erişilemiyor. Normal bir siteyse sayfayı yenileyin (F5).";
    return;
  }

  function showStatus(st) {
    const error = st.outputError || st.mirrorError;
    unlockBox.style.display = st.labelsUnlocked ? "none" : "block";
    errEl.style.display = error ? "block" : "none";
    errEl.textContent = error || "";
  }
  showStatus(status);
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.type === "sesyol_tab_status" && sender.tab?.id === tab.id && sender.frameId === 0) {
      showStatus(msg.status);
    }
  });

  populateSelect(primary, devices, status.outputLabel, "Varsayılan (Sistem)");
  populateSelect(mirror, devices, status.mirrorLabel, "Kapalı (Tek çıkış)");

  primary.addEventListener("change", async () => {
    const opt = primary.selectedOptions[0];
    await chrome.tabs.sendMessage(tab.id, {
      type: "set_output",
      device_label: opt?.value || null,
      device_short: opt?.dataset?.short || null,
    });
  });

  mirror.addEventListener("change", async () => {
    const opt = mirror.selectedOptions[0];
    await chrome.tabs.sendMessage(tab.id, {
      type: "set_mirror",
      device_label: opt?.value || null,
      device_short: opt?.dataset?.short || null,
    });
  });

  unlockBtn.addEventListener("click", async () => {
    await chrome.tabs.sendMessage(tab.id, { type: "unlock_labels" }, { frameId: 0 });
  });
}

init();
