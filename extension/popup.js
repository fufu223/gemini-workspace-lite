"use strict";

const LOOPBACK_IP = ["127", "0", "0", "1"].join(".");
const DEFAULT_CONSOLE_URL = `${"http:"}//${LOOPBACK_IP}:17890`;
const $ = (id) => document.getElementById(id);
let cachedWorkspaces = [];

function setStatus(text, kind = "") {
  const el = $("statusBox");
  el.textContent = text;
  el.className = `status${kind ? ` ${kind}` : ""}`;
}

function escAttr(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function escHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderAccounts(workspaceId, selectedClientId) {
  const sel = $("clientId");
  const ws = cachedWorkspaces.find((w) => w.id === workspaceId);
  const accounts = (ws && Array.isArray(ws.accounts)) ? ws.accounts : [];
  sel.innerHTML = `<option value="">自动匹配（不指定）</option>` + accounts
    .map((a) => `<option value="${escAttr(a.clientId)}">${escHtml(a.label || a.clientId)}</option>`)
    .join("");
  if (selectedClientId && accounts.some((a) => a.clientId === selectedClientId)) {
    sel.value = selectedClientId;
  }
}

function renderWorkspaces(workspaces, selectedWsId, selectedClientId) {
  cachedWorkspaces = Array.isArray(workspaces) ? workspaces : [];
  const sel = $("workspaceId");
  if (!cachedWorkspaces.length) {
    sel.innerHTML = `<option value="">未发现工作区</option>`;
    renderAccounts("", "");
    return;
  }
  sel.innerHTML = cachedWorkspaces
    .map((w) => `<option value="${escAttr(w.id)}">${escHtml(w.name)} (${w.status === "stopped" ? "已停" : "在线"})</option>`)
    .join("");
  const targetWs = (selectedWsId && cachedWorkspaces.some((w) => w.id === selectedWsId))
    ? selectedWsId
    : cachedWorkspaces[0].id;
  sel.value = targetWs;
  renderAccounts(targetWs, selectedClientId);
}

async function ping(consoleUrl, mirrorToken, selectedWsId, selectedClientId) {
  $("connectBtn").disabled = true;
  setStatus("正在连接本地 Lite 控制台…");
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "PING_CONSOLE", consoleUrl, mirrorToken }, (res) => {
      $("connectBtn").disabled = false;
      if (!res || !res.ok) {
        setStatus((res && res.error) ? res.error : "连接失败，请确认 Lite 正在运行且令牌正确。", "err");
        resolve(false);
        return;
      }
      renderWorkspaces(res.data.workspaces || [], selectedWsId, selectedClientId);
      setStatus(`已连接 Lite v${res.data.version || "1.0.0"}，请选择工作区与对应账号后保存。`, "ok");
      resolve(true);
    });
  });
}

document.addEventListener("DOMContentLoaded", () => {
  chrome.storage.local.get(
    {
      enabled: true,
      consoleUrl: DEFAULT_CONSOLE_URL,
      mirrorToken: "",
      workspaceId: "",
      clientId: "",
      lastSyncAt: "",
      lastChatTitle: "",
      lastTurnCount: 0,
      lastError: "",
    },
    async (cfg) => {
      $("enabled").checked = cfg.enabled !== false;
      $("consoleUrl").value = cfg.consoleUrl || DEFAULT_CONSOLE_URL;
      $("mirrorToken").value = cfg.mirrorToken || "";

      if (cfg.lastError) {
        setStatus(`最近同步失败：${cfg.lastError}`, "err");
      } else if (cfg.lastSyncAt) {
        const dt = new Date(cfg.lastSyncAt);
        const hm = Number.isNaN(dt.getTime()) ? cfg.lastSyncAt : dt.toLocaleTimeString();
        setStatus(`最近同步 ${hm} · 「${cfg.lastChatTitle || "当前对话"}」（${cfg.lastTurnCount || 0} 轮）`, "ok");
      }

      if (cfg.mirrorToken) {
        await ping(cfg.consoleUrl, cfg.mirrorToken, cfg.workspaceId, cfg.clientId);
      }
    },
  );

  $("workspaceId").addEventListener("change", () => {
    renderAccounts($("workspaceId").value, "");
  });

  $("connectBtn").addEventListener("click", () => {
    void ping($("consoleUrl").value.trim(), $("mirrorToken").value.trim(), $("workspaceId").value, $("clientId").value);
  });

  $("saveBtn").addEventListener("click", () => {
    const next = {
      enabled: $("enabled").checked,
      consoleUrl: $("consoleUrl").value.trim() || DEFAULT_CONSOLE_URL,
      mirrorToken: $("mirrorToken").value.trim(),
      workspaceId: $("workspaceId").value.trim(),
      clientId: $("clientId").value.trim(),
      lastError: "",
    };
    chrome.storage.local.set(next, () => {
      setStatus(next.enabled ? "已保存，打开或切换到 Gemini 网页对话即可自动镜像。" : "已暂停镜像同步。", "ok");
    });
  });
});
