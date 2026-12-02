"use strict";

const subfolderEl = document.getElementById("subfolder");
const patternEl = document.getElementById("filenamePattern");
const thumbEl = document.getElementById("downloadVideoThumbnail");
const quotedEl = document.getElementById("includeQuotedMedia");
const previewEl = document.getElementById("preview");
const statsEl = document.getElementById("stats");
const saveBtn = document.getElementById("saveBtn");
const clearHistoryBtn = document.getElementById("clearHistoryBtn");
const savedMsg = document.getElementById("savedMsg");

function sanitize(str, preserveSpaces = false) {
  let s = String(str || "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  if (!preserveSpaces) {
    s = s.replace(/\s+/g, "_").replace(/^_+|_+$/g, "");
  } else {
    s = s.replace(/^[\s.]+|[\s.]+$/g, "");
  }
  return s;
}

function updatePreview() {
  const sub = subfolderEl.value
    .split(/[/\\]+/)
    .map((part) => sanitize(part, true))
    .filter(Boolean)
    .join("/");
  const pat = (patternEl.value || "{account}_{tweetId}_{index}")
    .replace(/\{account\}/g, "NASA")
    .replace(/\{tweetId\}/g, "2127855687975747659")
    .replace(/\{index\}/g, "1")
    .replace(/\{date\}/g, "2026-12-02")
    .replace(/\{mediaKey\}/g, "HYepeBHWsAAgYHz");
  const file = `${sanitize(pat) || "NASA_2127855687975747659_1"}.mp4`;
  previewEl.textContent = sub ? `${sub}/${file}` : file;
}

subfolderEl.addEventListener("input", updatePreview);
patternEl.addEventListener("input", updatePreview);

async function init() {
  try {
    const res = await browser.runtime.sendMessage({ type: "XMD_GET_STATUS" });
    if (res?.settings) {
      subfolderEl.value = res.settings.subfolder ?? "X Media";
      patternEl.value = res.settings.filenamePattern ?? "{account}_{tweetId}_{index}";
      thumbEl.checked = Boolean(res.settings.downloadVideoThumbnail);
      quotedEl.checked = Boolean(res.settings.includeQuotedMedia);
      updatePreview();
    }
    if (typeof res?.cachedTweets === "number") {
      const dlCount = typeof res?.downloadedCount === "number" ? res.downloadedCount : 0;
      statsEl.textContent = `Cached: ${res.cachedTweets} · Downloaded: ${dlCount}`;
    }
  } catch (err) {
    console.warn("[XMD] Failed loading popup status:", err);
  }
}

clearHistoryBtn.addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "XMD_CLEAR_HISTORY" });
  const res = await browser.runtime.sendMessage({ type: "XMD_GET_STATUS" });
  if (typeof res?.cachedTweets === "number") {
    statsEl.textContent = `Cached: ${res.cachedTweets} · Downloaded: ${res.downloadedCount || 0}`;
  }
  savedMsg.textContent = "Cleared";
  savedMsg.classList.add("visible");
  setTimeout(() => {
    savedMsg.classList.remove("visible");
    savedMsg.textContent = "Saved";
  }, 1500);
});

saveBtn.addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "XMD_SAVE_SETTINGS",
    settings: {
      subfolder: subfolderEl.value.trim(),
      filenamePattern: patternEl.value.trim() || "{account}_{tweetId}_{index}",
      downloadVideoThumbnail: thumbEl.checked,
      includeQuotedMedia: quotedEl.checked
    }
  });

  savedMsg.classList.add("visible");
  setTimeout(() => savedMsg.classList.remove("visible"), 1500);
});

init();
