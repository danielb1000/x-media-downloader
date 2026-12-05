"use strict";

const MAX_CACHE_ENTRIES = 2500;
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024; // 16 MB safety cap per response
const MAX_DOWNLOADED_HISTORY = 50000;

const DEFAULT_SETTINGS = {
  subfolder: "X Media",
  filenamePattern: "{account}_{tweetId}_{index}",
  downloadVideoThumbnail: false,
  includeQuotedMedia: false
};

// LRU-ish Maps (insertion order refreshed on hit/set)
const tweetCache = new Map();
const posterKeyCache = new Map();

let downloadedSetPromise = null;
async function getDownloadedSet() {
  if (!downloadedSetPromise) {
    downloadedSetPromise = browser.storage.local
      .get({ downloadedTweetIds: [] })
      .then((res) => new Set(Array.isArray(res.downloadedTweetIds) ? res.downloadedTweetIds : []))
      .catch(() => new Set());
  }
  return downloadedSetPromise;
}

async function markTweetsDownloaded(ids) {
  const valid = ids.filter((id) => typeof id === "string" && /^\d+$/.test(id));
  if (valid.length === 0) return;

  const set = await getDownloadedSet();
  let changed = false;
  for (const id of valid) {
    if (!set.has(id)) {
      set.add(id);
      changed = true;
    }
  }
  if (!changed) return;

  let arr = Array.from(set);
  if (arr.length > MAX_DOWNLOADED_HISTORY) {
    arr = arr.slice(arr.length - MAX_DOWNLOADED_HISTORY);
    downloadedSetPromise = Promise.resolve(new Set(arr));
  }
  await browser.storage.local.set({ downloadedTweetIds: arr });
}

function setLru(map, key, value) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function getLru(map, key) {
  if (!key || !map.has(key)) return null;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

async function getSettings() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

/**
 * Extract the X media key from a pbs.twimg.com URL, e.g.:
 * https://pbs.twimg.com/media/HYepeBHWsAAgYHz?format=jpg&name=medium -> HYepeBHWsAAgYHz
 * https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/AbC.jpg -> AbC
 */
function extractMediaKey(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return "";
  try {
    const u = new URL(urlStr);
    const last = u.pathname.split("/").filter(Boolean).pop() || "";
    return last.replace(/\.[a-z0-9]+$/i, "");
  } catch {
    return "";
  }
}

/**
 * Upgrade a pbs.twimg.com/media URL to original quality (?format=<ext>&name=orig)
 * and return { url, ext }.
 */
function upgradePhotoUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.endsWith("twimg.com")) {
      return { url: rawUrl, ext: guessExtFromUrl(rawUrl, "jpg") };
    }
    if (u.pathname.includes("/media/")) {
      let format = u.searchParams.get("format");
      const match = u.pathname.match(/\.([a-z0-9]+)$/i);
      if (!format && match) {
        format = match[1].toLowerCase();
        u.pathname = u.pathname.slice(0, -match[0].length);
      }
      if (!format) format = "jpg";
      if (format === "jpeg") format = "jpg";
      u.searchParams.set("format", format);
      u.searchParams.set("name", "orig");
      return { url: u.toString(), ext: format };
    }
    u.searchParams.set("name", "orig");
    return { url: u.toString(), ext: guessExtFromUrl(u.toString(), "jpg") };
  } catch {
    return { url: rawUrl, ext: "jpg" };
  }
}

function guessExtFromUrl(urlStr, fallback = "mp4") {
  try {
    const u = new URL(urlStr);
    const fmt = u.searchParams.get("format");
    if (fmt) return fmt.toLowerCase() === "jpeg" ? "jpg" : fmt.toLowerCase();
    const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (m) return m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
  } catch {
    // ignore
  }
  return fallback;
}

function pickBestMp4Variant(variants) {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  const mp4s = variants.filter(
    (v) =>
      v &&
      typeof v.url === "string" &&
      (v.content_type === "video/mp4" || v.url.includes(".mp4"))
  );
  if (mp4s.length === 0) return null;
  mp4s.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
  return mp4s[0];
}

function normalizeMediaItem(m) {
  if (!m || typeof m !== "object") return null;

  const variants = m.video_info?.variants || m.variants;
  const thumbRaw =
    m.media_url_https || m.media_url || m.poster || m.thumbnail_url || "";
  const mediaKey =
    m.media_key || extractMediaKey(thumbRaw) || extractMediaKey(m.url) || "";

  if (Array.isArray(variants) && variants.length > 0) {
    const best = pickBestMp4Variant(variants);
    if (best) {
      const kind = m.type === "animated_gif" ? "gif" : "video";
      const thumbUpgraded = thumbRaw ? upgradePhotoUrl(thumbRaw) : null;
      return {
        kind,
        url: best.url,
        ext: "mp4",
        mediaKey: extractMediaKey(thumbRaw) || mediaKey,
        thumbnailUrl: thumbUpgraded ? thumbUpgraded.url : "",
        thumbnailExt: thumbUpgraded ? thumbUpgraded.ext : "jpg"
      };
    }
  }

  const photoRaw = m.media_url_https || m.media_url || m.url || "";
  if (photoRaw && photoRaw.includes("pbs.twimg.com/media")) {
    const upgraded = upgradePhotoUrl(photoRaw);
    if (upgraded) {
      return {
        kind: "photo",
        url: upgraded.url,
        ext: upgraded.ext,
        mediaKey: extractMediaKey(photoRaw) || mediaKey
      };
    }
  }

  return null;
}

function dedupeMedia(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || !item.url) continue;
    const dedupeKey = item.url.split("?")[0] + "|" + item.kind;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(item);
  }
  return out;
}

function cacheTweetRecord(tweetId, screenName, createdAt, mediaList) {
  if (!tweetId || !Array.isArray(mediaList) || mediaList.length === 0) return;
  const cleaned = dedupeMedia(mediaList);
  if (cleaned.length === 0) return;

  const existing = getLru(tweetCache, tweetId);
  const hasVideoNew = cleaned.some((x) => x.kind === "video" || x.kind === "gif");
  const hasVideoOld = existing?.media?.some(
    (x) => x.kind === "video" || x.kind === "gif"
  );

  // Prefer entries with more items or video variants over plain thumbnail-only entries
  if (
    !existing ||
    cleaned.length > existing.media.length ||
    (hasVideoNew && !hasVideoOld)
  ) {
    setLru(tweetCache, tweetId, {
      tweetId,
      screenName: screenName || existing?.screenName || "",
      createdAt: createdAt || existing?.createdAt || "",
      media: cleaned
    });
  } else if (screenName && !existing.screenName) {
    existing.screenName = screenName;
  }

  for (const item of cleaned) {
    if ((item.kind === "video" || item.kind === "gif") && item.mediaKey) {
      setLru(posterKeyCache, item.mediaKey, {
        tweetId,
        screenName: screenName || existing?.screenName || "",
        createdAt: createdAt || existing?.createdAt || "",
        item
      });
    }
  }
}

function extractScreenNameFromObj(obj) {
  if (!obj || typeof obj !== "object") return "";
  return (
    obj.core?.user_results?.result?.legacy?.screen_name ||
    obj.core?.user_results?.result?.core?.screen_name ||
    obj.user_results?.result?.legacy?.screen_name ||
    obj.user_results?.result?.core?.screen_name ||
    obj.author?.screen_name ||
    obj.user?.screen_name ||
    obj.legacy?.screen_name ||
    ""
  );
}

const MAX_JSON_WALK_NODES = 150000;

/**
 * Recursively walk any JSON object from X's API / SSR / Relay responses and
 * index tweet media by tweetId and poster mediaKey.
 */
function walkJsonForTweets(
  node,
  ctx = { tweetId: "", screenName: "", createdAt: "" },
  depth = 0,
  walkState = { visited: 0 }
) {
  if (!node || typeof node !== "object" || depth > 40) return;
  if (walkState.visited >= MAX_JSON_WALK_NODES) return;
  walkState.visited += 1;

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (walkState.visited >= MAX_JSON_WALK_NODES) return;
      walkJsonForTweets(node[i], ctx, depth + 1, walkState);
    }
    return;
  }

  let nextCtx = ctx;
  const candidateId =
    (typeof node.rest_id === "string" && /^\d{15,21}$/.test(node.rest_id) && node.rest_id) ||
    (typeof node.id_str === "string" && /^\d{15,21}$/.test(node.id_str) && node.id_str) ||
    (typeof node.tweet_id === "string" && /^\d{15,21}$/.test(node.tweet_id) && node.tweet_id) ||
    "";

  // Avoid mistaking a user object's rest_id for a tweetId: tweet objects typically
  // have legacy/extended_entities/mediaDetails/core/note_tweet/tweet_results or sit under tweet_results
  const looksLikeTweet =
    candidateId &&
    (node.legacy ||
      node.extended_entities ||
      node.mediaDetails ||
      node.entities ||
      node.note_tweet ||
      node.tweet_id ||
      node.full_text !== undefined ||
      node.text !== undefined);

  if (looksLikeTweet) {
    const sn = extractScreenNameFromObj(node) || ctx.screenName;
    const ca = node.legacy?.created_at || node.created_at || ctx.createdAt;
    nextCtx = { tweetId: candidateId, screenName: sn, createdAt: ca };

    const rawMedia =
      node.legacy?.extended_entities?.media ||
      node.extended_entities?.media ||
      node.mediaDetails ||
      node.legacy?.entities?.media ||
      node.entities?.media;

    if (Array.isArray(rawMedia) && rawMedia.length > 0) {
      const normalized = rawMedia.map(normalizeMediaItem).filter(Boolean);
      cacheTweetRecord(candidateId, sn, ca, normalized);
    }
  } else if (node.screen_name && typeof node.screen_name === "string" && ctx.tweetId && !ctx.screenName) {
    nextCtx = { ...ctx, screenName: node.screen_name };
  }

  // Generic / Relay-resilient fallback: if a node itself holds video_info or media_url_https
  if (node.video_info?.variants || (Array.isArray(node.variants) && node.variants[0]?.url?.includes("video.twimg.com"))) {
    const item = normalizeMediaItem(node);
    if (item) {
      if (item.mediaKey) {
        setLru(posterKeyCache, item.mediaKey, {
          tweetId: nextCtx.tweetId,
          screenName: nextCtx.screenName,
          createdAt: nextCtx.createdAt,
          item
        });
      }
      if (nextCtx.tweetId) {
        cacheTweetRecord(nextCtx.tweetId, nextCtx.screenName, nextCtx.createdAt, [item]);
      }
    }
  }

  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    if (walkState.visited >= MAX_JSON_WALK_NODES) return;
    const k = keys[i];
    if (k === "variants" || k === "sizes" || k === "features") continue;
    const val = node[k];
    if (val && typeof val === "object") {
      walkJsonForTweets(val, nextCtx, depth + 1, walkState);
    }
  }
}

/**
 * Extract tweets from raw text (JSON, NDJSON/stream chunks, or SSR HTML scripts).
 */
function extractFromResponseText(text) {
  if (!text || typeof text !== "string") return;
  const trimmed = text.trimStart();

  // Fast skip if no media indicators appear anywhere
  if (
    !text.includes("pbs.twimg.com") &&
    !text.includes("video.twimg.com") &&
    !text.includes("extended_entities") &&
    !text.includes("mediaDetails")
  ) {
    return;
  }

  // 1. Whole-body JSON
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      walkJsonForTweets(parsed);
      return;
    } catch {
      // Fall through to line/fragment parsing
    }
  }

  // 2. Line-delimited JSON / TanStack stream lines (e.g. `1:{"..."}` or `{...}`)
  const lines = text.split(/\r?\n/);
  if (lines.length > 1) {
    for (const line of lines) {
      if (!line.includes("twimg.com") && !line.includes("extended_entities")) continue;
      const idxBrace = line.indexOf("{");
      const idxBracket = line.indexOf("[");
      const start =
        idxBrace === -1 ? idxBracket : idxBracket === -1 ? idxBrace : Math.min(idxBrace, idxBracket);
      if (start !== -1) {
        try {
          const parsed = JSON.parse(line.slice(start));
          walkJsonForTweets(parsed);
        } catch {
          // ignore partial/non-JSON line
        }
      }
    }
  }

  // 3. Fallback scan for escaped or inline video.twimg.com MP4s near a media key inside HTML/SSR
  if (text.includes("video.twimg.com")) {
    const cleanText = text.replace(/\\u002F/g, "/").replace(/\\\//g, "/");
    const vidRegex = /https:\/\/video\.twimg\.com\/[^"'\\\s<>]+\.mp4(?:\?[^"'\\\s<>]*)?/g;
    let match;
    while ((match = vidRegex.exec(cleanText)) !== null) {
      const mp4Url = match[0];
      const windowStart = Math.max(0, match.index - 1200);
      const windowEnd = Math.min(cleanText.length, match.index + 1200);
      const snippet = cleanText.slice(windowStart, windowEnd);

      const posterMatch = snippet.match(/https:\/\/pbs\.twimg\.com\/[^"'\\\s<>]+/);
      const restIdMatch = snippet.match(/"(?:rest_id|id_str)"\s*:\s*"(\d{15,21})"/);
      const mediaKey = posterMatch ? extractMediaKey(posterMatch[0]) : "";
      const item = {
        kind: "video",
        url: mp4Url,
        ext: "mp4",
        mediaKey,
        thumbnailUrl: posterMatch ? upgradePhotoUrl(posterMatch[0])?.url || "" : "",
        thumbnailExt: "jpg"
      };
      if (mediaKey) {
        const existing = getLru(posterKeyCache, mediaKey);
        // Prefer larger bitrate/resolution URLs when scanning raw HTML
        if (!existing || mp4Url.length >= existing.item.url.length) {
          setLru(posterKeyCache, mediaKey, {
            tweetId: restIdMatch ? restIdMatch[1] : "",
            screenName: "",
            createdAt: "",
            item
          });
        }
      }
      if (restIdMatch) {
        cacheTweetRecord(restIdMatch[1], "", "", [item]);
      }
    }
  }
}

const SKIP_INTERCEPT_URL_RE =
  /\/(?:jot|scribe|live_pipeline|badge_count|hashflags|typing_indicator|client_event|dm\/)/i;

// Intercept X/Twitter responses at the network level (works for SSR HTML, GraphQL, Relay, TanStack)
browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    try {
      if (details.statusCode < 200 || details.statusCode >= 300) return {};
      if (details.url && SKIP_INTERCEPT_URL_RE.test(details.url)) return {};

      const headers = details.responseHeaders || [];
      const ctHeader = headers.find((h) => h.name.toLowerCase() === "content-type");
      const ct = (ctHeader?.value || "").toLowerCase();

      const shouldInspect =
        ct.includes("application/json") ||
        ct.includes("text/html") ||
        ct.includes("text/plain") ||
        ct.includes("x-ndjson") ||
        ct.includes("text/x-component");

      if (!shouldInspect) return {};

      const clHeader = headers.find((h) => h.name.toLowerCase() === "content-length");
      const contentLength = clHeader ? Number(clHeader.value) : 0;
      if (Number.isFinite(contentLength) && contentLength > MAX_CAPTURE_BYTES) {
        return {};
      }

      const filter = browser.webRequest.filterResponseData(details.requestId);
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let totalBytes = 0;
      const textChunks = [];
      let overflowed = false;

      filter.ondata = (event) => {
        filter.write(event.data);
        if (overflowed) return;
        totalBytes += event.data.byteLength;
        if (totalBytes <= MAX_CAPTURE_BYTES) {
          textChunks.push(decoder.decode(event.data, { stream: true }));
        } else {
          overflowed = true;
          textChunks.length = 0;
          try {
            filter.disconnect();
          } catch {
            // ignore
          }
        }
      };

      filter.onstop = () => {
        try {
          filter.disconnect();
        } catch {
          // ignore
        }
        if (!overflowed && textChunks.length > 0) {
          textChunks.push(decoder.decode());
          const fullText = textChunks.join("");
          textChunks.length = 0;
          setTimeout(() => {
            try {
              extractFromResponseText(fullText);
            } catch (err) {
              console.warn("[XMD] Failed parsing response:", err);
            }
          }, 0);
        }
      };

      filter.onerror = () => {
        textChunks.length = 0;
        try {
          filter.disconnect();
        } catch {
          // ignore
        }
      };
    } catch (err) {
      console.warn("[XMD] filterResponseData error:", err);
    }
    return {};
  },
  {
    urls: [
      "https://x.com/*",
      "https://*.x.com/*",
      "https://twitter.com/*",
      "https://*.twitter.com/*"
    ],
    types: ["main_frame", "xmlhttprequest"]
  },
  ["blocking", "responseHeaders"]
);

/**
 * Syndication token calculation (same algorithm used by Twitter embeds / react-tweet).
 */
function getSyndicationToken(tweetId) {
  return ((Number(tweetId) / 1e15) * Math.PI)
    .toString(36)
    .replace(/(0+|\.)/g, "");
}

async function fetchFromSyndication(tweetId) {
  if (!tweetId || !/^\d+$/.test(tweetId)) return null;
  const token = getSyndicationToken(tweetId);
  const url = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(
    tweetId
  )}&lang=en&token=${encodeURIComponent(token)}`;

  const res = await fetch(url, { credentials: "omit" });
  if (!res.ok) return null;

  const data = await res.json();
  if (!data || typeof data !== "object") return null;

  const screenName = data.user?.screen_name || "";
  const createdAt = data.created_at || "";
  const items = [];

  if (Array.isArray(data.mediaDetails) && data.mediaDetails.length > 0) {
    for (const m of data.mediaDetails) {
      const norm = normalizeMediaItem(m);
      if (norm) items.push(norm);
    }
  } else {
    if (Array.isArray(data.photos)) {
      for (const p of data.photos) {
        const norm = normalizeMediaItem({ media_url_https: p.url });
        if (norm) items.push(norm);
      }
    }
    if (data.video) {
      const norm = normalizeMediaItem({
        type: data.video.type || "video",
        media_url_https: data.video.poster || data.video.media_url_https || "",
        video_info: { variants: data.video.variants || [] }
      });
      if (norm) items.push(norm);
    }
  }

  const deduped = dedupeMedia(items);
  if (deduped.length === 0) return null;

  cacheTweetRecord(tweetId, screenName, createdAt, deduped);
  return { tweetId, screenName, createdAt, media: deduped };
}

function resolveFromDomHints(tweetId, account, mediaHints) {
  const items = [];
  let resolvedScreenName = account || "";
  let resolvedCreatedAt = "";

  // Check if video posters match our posterKeyCache
  const posters = Array.isArray(mediaHints?.videoPosters) ? mediaHints.videoPosters : [];
  for (const posterUrl of posters) {
    const key = extractMediaKey(posterUrl);
    if (key) {
      const hit = getLru(posterKeyCache, key);
      if (hit && hit.item) {
        items.push(hit.item);
        if (!resolvedScreenName && hit.screenName) resolvedScreenName = hit.screenName;
        if (!resolvedCreatedAt && hit.createdAt) resolvedCreatedAt = hit.createdAt;
      }
    }
  }

  // Direct non-blob video URLs if any
  const directVideos = Array.isArray(mediaHints?.directVideos) ? mediaHints.directVideos : [];
  for (const vUrl of directVideos) {
    if (typeof vUrl === "string" && vUrl.startsWith("https://")) {
      items.push({
        kind: "video",
        url: vUrl,
        ext: guessExtFromUrl(vUrl, "mp4"),
        mediaKey: extractMediaKey(vUrl)
      });
    }
  }

  // Photos scraped from light + shadow DOM
  const photos = Array.isArray(mediaHints?.photos) ? mediaHints.photos : [];
  for (const pUrl of photos) {
    const norm = normalizeMediaItem({ media_url_https: pUrl });
    if (norm) items.push(norm);
  }

  const deduped = dedupeMedia(items);
  if (deduped.length === 0) return null;

  return {
    tweetId: tweetId || "unknown",
    screenName: resolvedScreenName,
    createdAt: resolvedCreatedAt,
    media: deduped
  };
}

function sanitizeSegment(str, preserveSpaces = false) {
  let s = String(str || "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  if (!preserveSpaces) {
    s = s.replace(/\s+/g, "_").replace(/^_+|_+$/g, "");
  } else {
    s = s.replace(/^[\s.]+|[\s.]+$/g, "");
  }
  return s;
}

function formatDateSegment(createdAt) {
  const d = createdAt ? new Date(createdAt) : new Date();
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    return now.toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

function buildFilename(settings, meta, item, index, isThumbnail = false) {
  const account = sanitizeSegment((meta.screenName || "x_user").replace(/^@/, "")) || "x_user";
  const tweetId = sanitizeSegment(meta.tweetId || "tweet");
  const dateStr = formatDateSegment(meta.createdAt);
  const mediaKey = sanitizeSegment(item.mediaKey || `m${index}`);

  let base = (settings.filenamePattern || DEFAULT_SETTINGS.filenamePattern)
    .replace(/\{account\}/g, account)
    .replace(/\{tweetId\}/g, tweetId)
    .replace(/\{index\}/g, String(index))
    .replace(/\{date\}/g, dateStr)
    .replace(/\{mediaKey\}/g, mediaKey);

  base = sanitizeSegment(base) || `${account}_${tweetId}_${index}`;
  if (isThumbnail) base += "_thumb";
  const ext = sanitizeSegment(isThumbnail ? item.thumbnailExt || "jpg" : item.ext || "bin");
  const file = `${base}.${ext}`;

  const sub = String(settings.subfolder || "")
    .split(/[/\\]+/)
    .map((part) => sanitizeSegment(part, true))
    .filter(Boolean)
    .join("/");

  return sub ? `${sub}/${file}` : file;
}

function hasVideoMedia(rec) {
  return Boolean(rec?.media?.some((m) => m.kind === "video" || m.kind === "gif"));
}

function pickBetterRecord(current, candidate, domExpectsVideo) {
  if (!candidate || !Array.isArray(candidate.media) || candidate.media.length === 0) {
    return current;
  }
  if (!current || !Array.isArray(current.media) || current.media.length === 0) {
    return candidate;
  }
  const curHasVideo = hasVideoMedia(current);
  const candHasVideo = hasVideoMedia(candidate);
  if (domExpectsVideo && candHasVideo !== curHasVideo) {
    return candHasVideo ? candidate : current;
  }
  if (candidate.media.length > current.media.length) {
    return {
      ...candidate,
      screenName: candidate.screenName || current.screenName || "",
      createdAt: candidate.createdAt || current.createdAt || ""
    };
  }
  return current;
}

async function handleDownloadTweet(payload) {
  const { tweetId, account, mediaHints } = payload || {};
  const settings = await getSettings();

  let record = tweetId ? getLru(tweetCache, tweetId) : null;

  const domExpectsVideo =
    Array.isArray(mediaHints?.videoPosters) && mediaHints.videoPosters.length > 0;
  const expectedCount = Math.max(
    Number(mediaHints?.expectedCount || 0),
    Array.isArray(mediaHints?.photos) ? mediaHints.photos.length : 0
  );
  const cacheHasVideo = hasVideoMedia(record);
  const cacheIncomplete =
    !record ||
    (domExpectsVideo && !cacheHasVideo) ||
    (expectedCount > 0 && record.media.length < expectedCount);

  if (cacheIncomplete) {
    const domResolved = resolveFromDomHints(tweetId, account, mediaHints);
    const domVideoComplete =
      domExpectsVideo &&
      hasVideoMedia(domResolved) &&
      domResolved.media.length >= expectedCount;

    if (domVideoComplete) {
      record = pickBetterRecord(record, domResolved, domExpectsVideo);
    } else if (tweetId) {
      try {
        const synd = await fetchFromSyndication(tweetId);
        record = pickBetterRecord(record, synd, domExpectsVideo);
      } catch (err) {
        console.warn("[XMD] Syndication lookup failed:", err);
      }
    }

    // Final DOM fallback (handles protected/private tweets or incomplete API responses)
    if (
      !record ||
      record.media.length === 0 ||
      (expectedCount > 0 && record.media.length < expectedCount)
    ) {
      record = pickBetterRecord(record, domResolved, domExpectsVideo);
    }
  }

  if (!record || record.media.length === 0) {
    if (domExpectsVideo) {
      return {
        ok: false,
        error: "Could not resolve video stream (protected post or loaded before extension). Reload the page once and try again."
      };
    }
    return { ok: false, error: "No downloadable media found for this post." };
  }

  const finalMeta = {
    tweetId: record.tweetId || tweetId || "unknown",
    screenName: record.screenName || account || "x_user",
    createdAt: record.createdAt || ""
  };

  const downloadIds = [];
  let failedCount = 0;
  let lastError = "";
  for (let i = 0; i < record.media.length; i++) {
    const item = record.media[i];
    const filename = buildFilename(settings, finalMeta, item, i + 1, false);
    try {
      const id = await browser.downloads.download({
        url: item.url,
        filename,
        saveAs: false,
        conflictAction: "uniquify"
      });
      downloadIds.push(id);
    } catch (err) {
      failedCount += 1;
      lastError = err?.message || "Download failed.";
      console.warn("[XMD] Failed downloading media item:", item.url, err);
    }

    if (settings.downloadVideoThumbnail && (item.kind === "video" || item.kind === "gif") && item.thumbnailUrl) {
      const thumbFilename = buildFilename(settings, finalMeta, item, i + 1, true);
      try {
        await browser.downloads.download({
          url: item.thumbnailUrl,
          filename: thumbFilename,
          saveAs: false,
          conflictAction: "uniquify"
        });
      } catch (err) {
        console.warn("[XMD] Failed downloading thumbnail:", item.thumbnailUrl, err);
      }
    }
  }

  if (downloadIds.length === 0) {
    return { ok: false, error: lastError || "Could not start downloads." };
  }

  if (failedCount > 0) {
    return {
      ok: false,
      count: downloadIds.length,
      error: `Downloaded ${downloadIds.length} of ${record.media.length} files (${failedCount} failed).`
    };
  }

  await markTweetsDownloaded([finalMeta.tweetId, tweetId]);

  return { ok: true, count: downloadIds.length };
}

browser.runtime.onMessage.addListener((message) => {
  if (!message || typeof message !== "object") return;

  if (message.type === "XMD_DOWNLOAD_TWEET") {
    return handleDownloadTweet(message.payload).catch((err) => ({
      ok: false,
      error: err?.message || "Download failed."
    }));
  }

  if (message.type === "XMD_GET_STATUS") {
    return Promise.all([getSettings(), getDownloadedSet()]).then(([settings, dlSet]) => ({
      settings,
      cachedTweets: tweetCache.size,
      cachedPosters: posterKeyCache.size,
      downloadedCount: dlSet.size
    }));
  }

  if (message.type === "XMD_CLEAR_HISTORY") {
    downloadedSetPromise = Promise.resolve(new Set());
    return browser.storage.local.set({ downloadedTweetIds: [] }).then(() => ({ ok: true }));
  }

  if (message.type === "XMD_SAVE_SETTINGS") {
    const next = { ...DEFAULT_SETTINGS, ...(message.settings || {}) };
    return browser.storage.local.set(next).then(() => ({ ok: true, settings: next }));
  }
});
