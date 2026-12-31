"use strict";

const LOOPBACK_IP = ["127", "0", "0", "1"].join(".");
const DEFAULT_CONSOLE_URL = `${"http:"}//${LOOPBACK_IP}:17890`;

const DEFAULT_CONFIG = {
  enabled: true,
  consoleUrl: DEFAULT_CONSOLE_URL,
  mirrorToken: "",
  workspaceId: "",
  clientId: "",
};

function normalizeLoopbackUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (host !== LOOPBACK_IP && host !== "localhost" && host !== "[::1]") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

async function loadConfig() {
  return new Promise((resolve) => {
    chrome.storage.local.get(DEFAULT_CONFIG, (res) => resolve({ ...DEFAULT_CONFIG, ...res }));
  });
}

async function saveStatus(patch) {
  return new Promise((resolve) => {
    chrome.storage.local.set(patch, () => resolve());
  });
}

async function pingConsole(consoleUrlRaw, mirrorToken) {
  const baseUrl = normalizeLoopbackUrl(consoleUrlRaw);
  if (!baseUrl) {
    throw new Error("控制台地址仅允许本机回环地址（localhost 或本机 IP）。");
  }
  const token = String(mirrorToken || "").trim();
  if (!token) {
    throw new Error("请先填入本地控制台提供的镜像令牌。");
  }
  const res = await fetch(`${baseUrl}/api/mirror/ping`, {
    method: "GET",
    headers: { "X-Lite-Mirror-Token": token },
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    throw new Error((data && data.error) ? String(data.error) : `连接失败（HTTP ${res.status}）`);
  }
  return data;
}

async function forwardMirrorSync(payload) {
  const cfg = await loadConfig();
  if (!cfg.enabled) return { skipped: "disabled" };
  const baseUrl = normalizeLoopbackUrl(cfg.consoleUrl);
  const token = String(cfg.mirrorToken || "").trim();
  const workspaceId = String(cfg.workspaceId || "").trim();
  if (!baseUrl || !token || !workspaceId) {
    return { skipped: "unconfigured" };
  }

  const body = {
    workspaceId,
    ...(cfg.clientId ? { clientId: cfg.clientId } : {}),
    webChatId: payload.webChatId,
    title: payload.title || "",
    turns: Array.isArray(payload.turns) ? payload.turns : [],
  };

  try {
    const res = await fetch(`${baseUrl}/api/mirror/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Lite-Mirror-Token": token,
      },
      body: JSON.stringify(body),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) {
      const errMsg = (data && data.error) ? String(data.error) : `HTTP ${res.status}`;
      await saveStatus({ lastError: errMsg });
      return { ok: false, error: errMsg };
    }
    await saveStatus({
      lastSyncAt: new Date().toISOString(),
      lastChatId: payload.webChatId,
      lastChatTitle: payload.title || payload.webChatId,
      lastTurnCount: Array.isArray(payload.turns) ? payload.turns.length : 0,
      lastError: "",
    });
    return { ok: true, data };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "无法连接本地 Lite 控制台";
    await saveStatus({ lastError: msg });
    return { ok: false, error: msg };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;
  if (message.type === "MIRROR_SYNC" && message.payload) {
    void forwardMirrorSync(message.payload).then(sendResponse);
    return true;
  }
  if (message.type === "PING_CONSOLE") {
    void pingConsole(message.consoleUrl, message.mirrorToken)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  return false;
});
