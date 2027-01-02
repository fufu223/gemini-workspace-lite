(() => {
  "use strict";

  const DEBOUNCE_MS = 380;
  const URL_POLL_MS = 1000;
  const STREAM_SETTLE_MS = 1800;
  const CONTENT_STREAM_WINDOW_MS = 1600;

  let enabled = true;
  let lastUrl = location.href;
  let lastHash = "";
  let lastContentSig = "";
  let lastContentChangeAt = 0;
  let debounceTimer = null;
  let settleTimer = null;

  const IGNORED_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "PATH", "BUTTON", "MAT-ICON",
    "TOOLTIP", "FEEDBACK-BUTTONS", "MESSAGE-ACTIONS", "TTS-CONTROL",
    "SOURCE-FOOTNOTE", "SOURCES-CAROUSEL", "RESPONSE-ACTIONS",
  ]);

  const UI_CHROME_SELECTORS = [
    "button",
    "[role='button']",
    ".mat-mdc-button",
    ".code-block-decoration",
    ".copy-button",
    ".buttons",
    ".response-footer",
    ".action-buttons",
    "[aria-hidden='true']",
    ".cdk-visually-hidden",
    ".sr-only",
    ".visually-hidden",
    "[hidden]",
  ].join(",");

  function parseWebChatId(pathname) {
    const path = String(pathname || "");
    const appMatch = path.match(/^\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]{6,120})(?:\/|$)/);
    if (appMatch) return appMatch[1];
    const gemMatch = path.match(/^\/(?:u\/\d+\/)?gem\/[A-Za-z0-9_-]+\/([A-Za-z0-9_-]{6,120})(?:\/|$)/);
    if (gemMatch) return gemMatch[1];
    return "";
  }

  function cleanTitle(raw) {
    const s = String(raw || "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return "";
    const stripped = s
      .replace(/\s*[-–—|]\s*(?:Google\s+)?Gemini$/i, "")
      .replace(/^(?:Google\s+)?Gemini$/i, "")
      .trim();
    return stripped.slice(0, 80);
  }

  function extractChatTitle() {
    const selectors = [
      "[data-test-id='conversation-title']",
      ".conversation-title",
      ".selected .conversation-title",
      "a.selected[href*='/app/']",
      "header h1",
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const t = cleanTitle(el.textContent);
        if (t) return t;
      }
    }
    return cleanTitle(document.title);
  }

  function isHiddenOrChrome(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (IGNORED_TAGS.has(el.tagName)) return true;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const cls = el.classList;
    if (cls && (cls.contains("cdk-visually-hidden") || cls.contains("sr-only") || cls.contains("visually-hidden"))) {
      return true;
    }
    const role = el.getAttribute("role");
    if (role === "button" || role === "toolbar" || role === "menu") return true;
    return false;
  }

  function extractCodeBlock(node) {
    const codeEl = node.querySelector("code") || node;
    let lang = "";
    const cls = String(codeEl.className || "");
    const langMatch = cls.match(/language-([A-Za-z0-9_+#.-]+)/i);
    if (langMatch) lang = langMatch[1];
    if (!lang) {
      const header = node.closest("code-block")?.querySelector(".code-block-decoration span, .language");
      if (header && header.textContent) {
        const candidate = header.textContent.trim().split(/\s+/)[0] || "";
        if (/^[A-Za-z0-9_+#.-]{1,20}$/.test(candidate)) lang = candidate.toLowerCase();
      }
    }
    const text = String(codeEl.textContent || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
    if (!text.trim()) return "";
    return `\n\`\`\`${lang}\n${text}\n\`\`\`\n\n`;
  }

  function extractTable(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll("tr"));
    if (!rows.length) return "";
    const matrix = rows.map((tr) =>
      Array.from(tr.children)
        .filter((c) => c.tagName === "TH" || c.tagName === "TD")
        .map((cell) =>
          String(cell.textContent || "")
            .replace(/\s+/g, " ")
            .replace(/\|/g, "\\|")
            .trim(),
        ),
    ).filter((r) => r.length > 0);
    if (!matrix.length) return "";
    const cols = Math.max(...matrix.map((r) => r.length));
    const padRow = (r) => {
      const out = r.slice(0, cols);
      while (out.length < cols) out.push("");
      return `| ${out.join(" | ")} |`;
    };
    const sep = `| ${Array(cols).fill("---").join(" | ")} |`;
    const lines = [padRow(matrix[0]), sep, ...matrix.slice(1).map(padRow)];
    return `\n${lines.join("\n")}\n\n`;
  }

  function nodeToMarkdown(node, listDepth = 0) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      return String(node.nodeValue || "").replace(/\u00a0/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    if (isHiddenOrChrome(node)) return "";

    const tag = node.tagName;
    if (tag === "PRE") return extractCodeBlock(node);
    if (tag === "CODE-BLOCK") {
      const pre = node.querySelector("pre");
      if (pre) return extractCodeBlock(pre);
    }
    if (tag === "TABLE") return extractTable(node);
    if (tag === "BR") return "\n";
    if (tag === "HR") return "\n---\n\n";

    if (tag === "CODE") {
      if (node.closest("pre")) return String(node.textContent || "");
      const txt = String(node.textContent || "").replace(/`/g, "\\`").trim();
      return txt ? `\`${txt}\`` : "";
    }

    const childrenMd = () =>
      Array.from(node.childNodes)
        .map((c) => nodeToMarkdown(c, listDepth))
        .join("");

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      const inner = childrenMd().replace(/\s+/g, " ").trim();
      return inner ? `\n${"#".repeat(level)} ${inner}\n\n` : "";
    }
    if (tag === "P") {
      const inner = childrenMd().trim();
      return inner ? `${inner}\n\n` : "";
    }
    if (tag === "STRONG" || tag === "B") {
      const inner = childrenMd().trim();
      return inner ? `**${inner}**` : "";
    }
    if (tag === "EM" || tag === "I") {
      const inner = childrenMd().trim();
      return inner ? `*${inner}*` : "";
    }
    if (tag === "A") {
      const inner = childrenMd().trim();
      const href = node.getAttribute("href") || "";
      if (!inner) return "";
      if (/^https?:\/\//i.test(href) && inner !== href) return `[${inner}](${href})`;
      return inner;
    }
    if (tag === "BLOCKQUOTE") {
      const inner = childrenMd().trim();
      if (!inner) return "";
      return `\n${inner.split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
    }
    if (tag === "UL" || tag === "OL") {
      const ordered = tag === "OL";
      let idx = 1;
      const lines = [];
      for (const child of Array.from(node.children)) {
        if (child.tagName !== "LI") continue;
        const inner = Array.from(child.childNodes)
          .map((c) => nodeToMarkdown(c, listDepth + 1))
          .join("")
          .trim()
          .replace(/\n{2,}/g, "\n");
        if (!inner) continue;
        const indent = "  ".repeat(listDepth);
        const bullet = ordered ? `${idx++}. ` : "- ";
        const formatted = inner
          .split("\n")
          .map((line, i) => (i === 0 ? `${indent}${bullet}${line}` : `${indent}  ${line}`))
          .join("\n");
        lines.push(formatted);
      }
      return lines.length ? `\n${lines.join("\n")}\n\n` : "";
    }

    const raw = childrenMd();
    if (tag === "DIV" || tag === "SECTION" || tag === "ARTICLE") {
      return raw.endsWith("\n") ? raw : `${raw}\n`;
    }
    return raw;
  }

  function normalizeMarkdown(md) {
    return String(md || "")
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function extractPlainText(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    try {
      clone.querySelectorAll(UI_CHROME_SELECTORS).forEach((n) => n.remove());
      clone.querySelectorAll("[style]").forEach((n) => {
        const st = String(n.getAttribute("style") || "").replace(/\s+/g, "").toLowerCase();
        if (st.includes("display:none") || st.includes("visibility:hidden")) n.remove();
      });
    } catch {}
    return String(clone.textContent || "")
      .replace(/\u00a0/g, " ")
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function extractUserText(queryEl) {
    if (!queryEl) return "";
    // 1. Prefer explicit query-text lines so outer wrappers & visually-hidden screen-reader copies are excluded
    const lines = Array.from(queryEl.querySelectorAll(".query-text-line"));
    const topLines = lines.filter((el) => !lines.some((other) => other !== el && other.contains(el)));
    if (topLines.length) {
      const joined = topLines.map((el) => extractPlainText(el)).filter(Boolean).join("\n").trim();
      if (joined) return joined;
    }
    // 2. Fallback strictly in priority order (most specific inner container first)
    const orderedSelectors = [
      ".query-text",
      "[data-test-id='user-query-text']",
      ".user-query-bubble-with-background",
    ];
    for (const sel of orderedSelectors) {
      const node = queryEl.querySelector(sel);
      if (node) {
        const text = extractPlainText(node);
        if (text) return text;
      }
    }
    return extractPlainText(queryEl);
  }

  function extractModelParts(respEl) {
    if (!respEl) return { thoughtsText: "", assistantText: "" };
    const thoughtNode = respEl.querySelector(
      "model-thoughts, .thoughts-content, .thought-process, [data-test-id*='thought']",
    );
    const thoughtsText = thoughtNode ? normalizeMarkdown(nodeToMarkdown(thoughtNode)) : "";

    const contentCandidates = Array.from(
      respEl.querySelectorAll("message-content, .model-response-text, .markdown-main-panel, .markdown"),
    ).filter((el) => !thoughtNode || !thoughtNode.contains(el));

    // Prefer top-level message-content nodes (avoid nesting duplicates)
    const topNodes = contentCandidates.filter(
      (el) => !contentCandidates.some((other) => other !== el && other.contains(el)),
    );

    let assistantText = "";
    if (topNodes.length) {
      assistantText = normalizeMarkdown(topNodes.map((n) => nodeToMarkdown(n)).join("\n\n"));
    } else {
      const clone = respEl.cloneNode(true);
      try {
        clone.querySelectorAll("model-thoughts, .thoughts-content, .thought-process, [data-test-id*='thought']").forEach((n) => n.remove());
      } catch {}
      assistantText = normalizeMarkdown(nodeToMarkdown(clone));
    }
    // Preserve Gemini Canvas / deliverable file chips rendered outside regular markdown paragraphs.
    try {
      const chipEls = Array.from(
        respEl.querySelectorAll(
          "immersive-entry-chip, .immersive-entry-chip, [data-test-id*='artifact'], [data-test-id*='immersive'], [data-test-id*='file-chip'], .attachment-card, a[download]",
        ),
      );
      const foundFiles = [];
      const seen = new Set();
      for (const chip of chipEls) {
        const candidates = [
          chip.getAttribute("download") || "",
          chip.getAttribute("data-filename") || "",
          chip.getAttribute("aria-label") || "",
          chip.textContent || "",
        ];
        for (const raw of candidates) {
          const matches = String(raw).match(/[A-Za-z0-9_./-]+\.(?:html?|md|markdown|tsx?|jsx?|css|json|py|sql|ya?ml|txt|csv|svg|pdf|docx|xlsx|pptx)\b/gi);
          if (!matches) continue;
          for (const fname of matches) {
            const key = fname.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            if (!assistantText.toLowerCase().includes(key)) {
              foundFiles.push(fname);
            }
          }
        }
      }
      if (foundFiles.length) {
        const suffix = `\n\n交付文件：${foundFiles.map((f) => `\`${f}\``).join(" · ")}`;
        assistantText = `${assistantText}${suffix}`.trim();
      }
    } catch {}
    return { thoughtsText, assistantText };
  }

  function hasCompletedResponseActions(respEl) {
    if (!respEl) return false;
    const actionEl = respEl.querySelector(
      "message-actions, response-actions, feedback-buttons, .response-footer button[aria-label*='Copy' i], .response-footer button[aria-label*='复制'], button[aria-label*='Good response' i], button[aria-label*='Redo' i], button[aria-label*='重新生成']"
    );
    return Boolean(actionEl && actionEl.offsetParent !== null);
  }

  function isResponseStreaming(respEl, hasFreshContentChange) {
    const stopBtn = document.querySelector(
      "button[aria-label*='Stop' i], button[aria-label*='停止'], [data-test-id='stop-button']",
    );
    if (stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled) return true;
    const hasDoneActions = hasCompletedResponseActions(respEl);
    if (respEl && !hasDoneActions) {
      if (respEl.getAttribute("aria-busy") === "true") return true;
      if (respEl.querySelector("[aria-busy='true'], .loading-indicator, .response-streaming")) return true;
    }
    if (hasDoneActions) return false;
    return Boolean(hasFreshContentChange && (Date.now() - lastContentChangeAt < CONTENT_STREAM_WINDOW_MS));
  }

  function extractTurns() {
    const turnContainers = Array.from(
      document.querySelectorAll("div.conversation-container, [data-test-id='conversation-turn']"),
    );
    const turns = [];
    const rawItems = [];

    if (turnContainers.length) {
      turnContainers.forEach((box) => {
        const q = box.querySelector("user-query, [data-test-id='user-query']");
        const r = box.querySelector("model-response, [data-test-id='model-response']");
        const userText = extractUserText(q);
        const { thoughtsText, assistantText } = extractModelParts(r);
        if (!userText && !thoughtsText && !assistantText) return;
        rawItems.push({ userText, thoughtsText, assistantText, respEl: r });
      });
    }

    if (!rawItems.length) {
      // Fallback: pair standalone user-query and model-response elements in document order
      const nodes = Array.from(document.querySelectorAll("user-query, model-response"));
      let current = null;
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const tag = el.tagName.toLowerCase();
        if (tag === "user-query") {
          const userText = extractUserText(el);
          current = { userText, thoughtsText: "", assistantText: "", respEl: null };
          rawItems.push(current);
        } else if (tag === "model-response") {
          const { thoughtsText, assistantText } = extractModelParts(el);
          if (!current || current.assistantText) {
            current = { userText: "", thoughtsText, assistantText, respEl: el };
            rawItems.push(current);
          } else {
            current.thoughtsText = thoughtsText;
            current.assistantText = assistantText;
            current.respEl = el;
          }
        }
      }
    }

    const filtered = rawItems.filter((t) => Boolean(t.userText || t.thoughtsText || t.assistantText));
    const last = filtered[filtered.length - 1];
    const contentSig = last ? `${filtered.length}:${last.thoughtsText.length}:${last.assistantText.length}:${last.assistantText.slice(-40)}` : "";
    const hasFreshContentChange = Boolean(contentSig && contentSig !== lastContentSig);
    if (hasFreshContentChange) {
      lastContentSig = contentSig;
      lastContentChangeAt = Date.now();
    }

    filtered.forEach((item, idx) => {
      const isLast = idx === filtered.length - 1;
      turns.push({
        turnIndex: idx,
        userText: item.userText,
        thoughtsText: item.thoughtsText,
        assistantText: item.assistantText,
        streaming: isLast && isResponseStreaming(item.respEl, Date.now() - lastContentChangeAt < CONTENT_STREAM_WINDOW_MS),
      });
    });
    return turns;
  }

  function fastHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `${str.length}:${h >>> 0}`;
  }

  function collectAndSend(force = false) {
    if (!enabled) return;
    const webChatId = parseWebChatId(location.pathname);
    if (!webChatId) return;
    const turns = extractTurns();
    if (!turns.length) return;
    const title = extractChatTitle();
    const payload = {
      webChatId,
      title,
      url: location.origin + location.pathname,
      turns,
    };
    const hash = fastHash(JSON.stringify(payload));
    if (!force && hash === lastHash) return;
    lastHash = hash;
    try {
      chrome.runtime.sendMessage({ type: "MIRROR_SYNC", payload }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension context may be reloaded; silently ignore.
    }
  }

  function scheduleSync() {
    if (!enabled) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      collectAndSend(false);
    }, DEBOUNCE_MS);
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      collectAndSend(false);
    }, STREAM_SETTLE_MS);
  }

  const observer = new MutationObserver(() => {
    scheduleSync();
  });

  function startObserver() {
    if (!document.body) return;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    setTimeout(() => collectAndSend(true), 800);
  }

  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      lastHash = "";
      scheduleSync();
    }
  }, URL_POLL_MS);

  chrome.storage.local.get({ enabled: true }, (cfg) => {
    enabled = cfg.enabled !== false;
    startObserver();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.enabled) return;
    enabled = changes.enabled.newValue !== false;
    if (enabled) {
      lastHash = "";
      collectAndSend(true);
    }
  });
})();
