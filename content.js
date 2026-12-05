"use strict";

(() => {
  const BTN_MARKER_CLASS = "xmd-dl-wrap";
  const DEFAULT_PILL_CLASS =
    "x-engagement-pill h-9 px-2.5 [&>:first-child]:size-[18.75px] before:bg-brand/10";
  const STATUS_PATH_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)(?:\/(photo|video)\/\d+)?/;

  let includeQuotedMedia = false;
  let downloadedIds = new Set();
  let scanScheduled = false;
  let toastTimer = null;

  // Load initial preferences & downloaded history and react to changes live
  browser.storage.local
    .get({ includeQuotedMedia: false, downloadedTweetIds: [] })
    .then((res) => {
      includeQuotedMedia = Boolean(res.includeQuotedMedia);
      downloadedIds = new Set(Array.isArray(res.downloadedTweetIds) ? res.downloadedTweetIds : []);
      syncAllButtonStates();
      scheduleScan();
    })
    .catch(() => {});

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.includeQuotedMedia) {
      includeQuotedMedia = Boolean(changes.includeQuotedMedia.newValue);
      document.querySelectorAll(`.${BTN_MARKER_CLASS}`).forEach((el) => el.remove());
      scheduleScan();
    }
    if (changes.downloadedTweetIds) {
      const next = changes.downloadedTweetIds.newValue;
      downloadedIds = new Set(Array.isArray(next) ? next : []);
      syncAllButtonStates();
    }
  });

  function createSvgElement(pathD, extraClass = "") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("width", "1em");
    svg.setAttribute("height", "1em");
    svg.setAttribute("aria-hidden", "true");
    svg.style.display = "flex";
    if (extraClass) svg.setAttribute("class", extraClass);

    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pathD);
    svg.appendChild(path);
    return svg;
  }

  function createSpinnerSvg() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("width", "1em");
    svg.setAttribute("height", "1em");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "xmd-spinner");
    svg.style.display = "flex";

    const track = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    track.setAttribute("cx", "12");
    track.setAttribute("cy", "12");
    track.setAttribute("r", "9");
    track.setAttribute("stroke", "currentColor");
    track.setAttribute("stroke-opacity", "0.25");
    track.setAttribute("stroke-width", "2.5");

    const arc = document.createElementNS("http://www.w3.org/2000/svg", "path");
    arc.setAttribute("d", "M12 3a9 9 0 0 1 9 9");
    arc.setAttribute("stroke", "currentColor");
    arc.setAttribute("stroke-width", "2.5");
    arc.setAttribute("stroke-linecap", "round");

    svg.appendChild(track);
    svg.appendChild(arc);
    return svg;
  }

  // Standard 24px download tray + arrow icon matching XDS weight
  const ICON_DOWNLOAD_D =
    "M12 3.5a.75.75 0 0 1 .75.75v9.69l3.22-3.22a.75.75 0 1 1 1.06 1.06l-4.5 4.5a.75.75 0 0 1-1.06 0l-4.5-4.5a.75.75 0 1 1 1.06-1.06l3.22 3.22V4.25A.75.75 0 0 1 12 3.5ZM4.5 16.25a.75.75 0 0 1 .75.75v1.75c0 .414.336.75.75.75h12a.75.75 0 0 0 .75-.75V17a.75.75 0 0 1 1.5 0v1.75A2.25 2.25 0 0 1 18 21H6a2.25 2.25 0 0 1-2.25-2.25V17a.75.75 0 0 1 .75-.75Z";
  // Harvested tray + stacked bars icon for downloaded posts
  const ICON_HARVESTED_D =
    "M17.5,16.5h-11v-3h11V16.5z M17.5,9.3h-11v3h11V9.3z M17.5,5h-11v3h11V5z M19,15l0,3.5c0,0.3-0.2,0.5-0.5,0.5h-13C5.2,19,5,18.8,5,18.5V15H3v3.5C3,19.9,4.1,21,5.5,21h13c1.4,0,2.5-1.1,2.5-2.5l0-3.5H19z";
  const ICON_ERROR_D =
    "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 7.75a.75.75 0 0 1 .75.75v4.5a.75.75 0 0 1-1.5 0V8.5a.75.75 0 0 1 .75-.75Zm0 8.5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z";

  function setButtonState(btn, state) {
    btn.dataset.xmdState = state;
    const pill = btn.querySelector(".x-engagement-pill") || btn;
    pill.textContent = "";

    if (state === "loading") {
      btn.disabled = true;
      btn.title = "Downloading media...";
      btn.setAttribute("aria-label", "Downloading media");
      pill.appendChild(createSpinnerSvg());
    } else if (state === "done") {
      btn.disabled = false;
      btn.title = "Downloaded (click to download again)";
      btn.setAttribute("aria-label", "Downloaded media");
      pill.appendChild(createSvgElement(ICON_HARVESTED_D));
    } else if (state === "downloaded") {
      btn.disabled = false;
      btn.title = "Downloaded (click to download again)";
      btn.setAttribute("aria-label", "Downloaded media");
      pill.appendChild(createSvgElement(ICON_HARVESTED_D));
    } else if (state === "error") {
      btn.disabled = false;
      btn.title = "Download failed (click to retry)";
      btn.setAttribute("aria-label", "Download failed");
      pill.appendChild(createSvgElement(ICON_ERROR_D));
    } else {
      btn.disabled = false;
      btn.title = "Download media";
      btn.setAttribute("aria-label", "Download media");
      pill.appendChild(createSvgElement(ICON_DOWNLOAD_D));
    }
  }

  function syncAllButtonStates() {
    document.querySelectorAll(".xmd-dl-btn").forEach((btn) => {
      const st = btn.dataset.xmdState;
      if (st === "loading" || st === "done" || st === "error") return;
      const tid = btn.dataset.xmdTweetId;
      const targetState = tid && downloadedIds.has(tid) ? "downloaded" : "idle";
      if (st !== targetState) {
        setButtonState(btn, targetState);
      }
    });
  }

  function showToast(text, isError = false) {
    let toast = document.getElementById("xmd-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "xmd-toast";
      toast.className = "xmd-toast";
      document.body.appendChild(toast);
    }
    toast.textContent = text;
    toast.classList.toggle("xmd-toast-error", isError);
    toast.classList.add("xmd-toast-visible");

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove("xmd-toast-visible");
    }, isError ? 4200 : 2200);
  }

  /**
   * Check whether `el` sits inside a nested quote-tweet / card link inside `scopeRoot`.
   * Note: in the XDS DOM, the main tweet <article> itself sits inside an outer <div role="link">,
   * so we specifically check ancestors strictly BELOW `scopeRoot`.
   */
  function isInsideNestedLink(scopeRoot, el) {
    let cur = el.parentElement;
    while (cur && cur !== scopeRoot) {
      if (cur.getAttribute?.("role") === "link") {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  /**
   * Extract canonical { tweetId, account } from an <article> or modal scope.
   */
  function extractTweetMeta(scopeRoot) {
    let canonical = null;
    let mediaLink = null;

    if (scopeRoot) {
      const links = scopeRoot.querySelectorAll('a[href*="/status/"]');
      for (const a of links) {
        if (isInsideNestedLink(scopeRoot, a)) continue;
        const href = a.getAttribute("href") || "";
        let pathname = href;
        if (href.startsWith("http")) {
          try {
            pathname = new URL(href).pathname;
          } catch {
            continue;
          }
        }
        const m = pathname.match(STATUS_PATH_RE);
        if (!m) continue;
        const info = {
          account: m[1] === "i" ? "" : m[1],
          tweetId: m[2]
        };
        if (!m[3]) {
          // Canonical timestamp/permalink (no /photo/ or /video/ suffix)
          canonical = info;
          break;
        } else if (!mediaLink) {
          mediaLink = info;
        }
      }
    }

    if (canonical) return canonical;
    if (mediaLink) return mediaLink;

    // Fallback: current URL (e.g. focal tweet or photo lightbox modal)
    const locMatch = window.location.pathname.match(STATUS_PATH_RE);
    if (locMatch) {
      return {
        account: locMatch[1] === "i" ? "" : locMatch[1],
        tweetId: locMatch[2]
      };
    }

    return { account: "", tweetId: "" };
  }

  /**
   * Traverse `scopeRoot` (including open Shadow DOM roots) to detect downloadable media
   * and collect fallback hints (photo URLs, video posters, direct video URLs).
   */
  function collectMediaInfo(scopeRoot, allowQuoted) {
    const photos = [];
    const videoPosters = [];
    const directVideos = [];
    const mediaPaths = new Set();
    let slideCount = 0;
    let hasMedia = false;
    const isDialogScope = scopeRoot?.getAttribute?.("role") === "dialog";

    function visit(node, inNestedCard) {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) return;

      // In a Media Viewer dialog, skip sidebar <article> posts/replies so only the viewer pane is scanned.
      if (isDialogScope && node !== scopeRoot && node.tagName === "ARTICLE") {
        return;
      }

      const nextNested =
        inNestedCard || (node !== scopeRoot && node.getAttribute?.("role") === "link");

      if (nextNested && !allowQuoted) {
        return;
      }

      if (isDialogScope && node.getAttribute?.("role") === "listitem") {
        slideCount += 1;
      }

      const tag = node.tagName;
      if (tag === "VIDEO") {
        hasMedia = true;
        const poster = node.getAttribute("poster") || node.poster || "";
        if (poster) videoPosters.push(poster);
        const src = node.currentSrc || node.getAttribute("src") || "";
        if (src && src.startsWith("https://")) {
          directVideos.push(src);
        }
        node.querySelectorAll("source[src]").forEach((s) => {
          const sSrc = s.getAttribute("src") || "";
          if (sSrc.startsWith("https://")) directVideos.push(sSrc);
        });
      } else if (tag === "A") {
        const href = node.getAttribute("href") || "";
        const m = href.match(/\/status\/\d+\/(?:photo|video)\/\d+/);
        if (m) {
          hasMedia = true;
          mediaPaths.add(m[0]);
        }
      } else if (tag === "IMG") {
        const src = node.currentSrc || node.getAttribute("src") || "";
        if (src.includes("pbs.twimg.com/media")) {
          hasMedia = true;
          photos.push(src);
        }
      }

      if (node.shadowRoot) {
        for (const child of node.shadowRoot.children) {
          visit(child, nextNested);
        }
      }
      for (const child of node.children) {
        visit(child, nextNested);
      }
    }

    if (scopeRoot) {
      visit(scopeRoot, false);
    }

    const uniquePhotos = [...new Set(photos)];
    const uniquePosters = [...new Set(videoPosters)];
    const uniqueVideos = [...new Set(directVideos)];
    const expectedCount = Math.max(
      mediaPaths.size,
      isDialogScope ? slideCount : 0,
      uniquePhotos.length + uniquePosters.length + uniqueVideos.length
    );

    return {
      hasMedia,
      mediaHints: {
        photos: uniquePhotos,
        videoPosters: uniquePosters,
        directVideos: uniqueVideos,
        expectedCount
      }
    };
  }

  function gatherMediaHintsForClick(scopeRoot, mediaScopeRoot, tweetId) {
    const effectiveMediaRoot = mediaScopeRoot || scopeRoot;
    const { mediaHints } = collectMediaInfo(
      effectiveMediaRoot,
      mediaScopeRoot ? true : includeQuotedMedia
    );

    // If clicked from a Media Viewer dialog (whose carousel virtualizes off-screen slides),
    // also merge hints from any matching <article> on the page for protected-tweet fallback.
    if (
      tweetId &&
      (effectiveMediaRoot?.getAttribute?.("role") === "dialog" ||
        scopeRoot?.closest?.('[role="dialog"]'))
    ) {
      const photos = new Set(mediaHints.photos);
      const videoPosters = new Set(mediaHints.videoPosters);
      const directVideos = new Set(mediaHints.directVideos);
      let expectedCount = mediaHints.expectedCount || 0;

      for (const art of document.querySelectorAll("article")) {
        if (art === scopeRoot) continue;
        if (extractTweetMeta(art).tweetId !== tweetId) continue;
        const extra = collectMediaInfo(art, includeQuotedMedia).mediaHints;
        extra.photos.forEach((p) => photos.add(p));
        extra.videoPosters.forEach((p) => videoPosters.add(p));
        extra.directVideos.forEach((v) => directVideos.add(v));
        expectedCount = Math.max(expectedCount, extra.expectedCount || 0);
      }

      return {
        photos: [...photos],
        videoPosters: [...videoPosters],
        directVideos: [...directVideos],
        expectedCount
      };
    }

    return mediaHints;
  }

  function getActionBarAnchors(group) {
    if (!group) return null;
    const bookmarkAction =
      group.querySelector('[data-engagement-action="bookmark"]') ||
      group.querySelector('[data-testid="bookmark"]') ||
      group.querySelector('button[aria-label*="Bookmark" i]');
    const shareAction =
      group.querySelector('[data-engagement-action="share"]') ||
      group.querySelector('button[aria-label*="Share" i]');
    if (!bookmarkAction && !shareAction) return null;
    return { bookmarkAction, shareAction };
  }

  function getSiblingPillClass(anchors) {
    const sharePill = anchors?.shareAction?.querySelector?.(".x-engagement-pill");
    if (sharePill?.className) return sharePill.className;

    const bookmarkEl = anchors?.bookmarkAction;
    const bookmarkPill =
      bookmarkEl?.querySelector?.(".x-engagement-pill") ||
      (bookmarkEl?.classList?.contains("x-engagement-pill") ? bookmarkEl : null);
    if (bookmarkPill?.className) return bookmarkPill.className;

    return DEFAULT_PILL_CLASS;
  }

  function buildDownloadButton(scopeRoot, options = {}) {
    const { pillClass, mediaScopeRoot } = options;
    const initialMeta = extractTweetMeta(scopeRoot);
    const wrap = document.createElement("div");
    wrap.className = BTN_MARKER_CLASS;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "group x-engagement-button transition-colors hover:text-brand text-secondary xmd-dl-btn";
    btn.dataset.xmdTweetId = initialMeta.tweetId || "";

    const pill = document.createElement("span");
    pill.className = pillClass || DEFAULT_PILL_CLASS;
    btn.appendChild(pill);
    wrap.appendChild(btn);

    setButtonState(
      btn,
      initialMeta.tweetId && downloadedIds.has(initialMeta.tweetId) ? "downloaded" : "idle"
    );

    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("mousedown", (e) => e.stopPropagation());

    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (btn.dataset.xmdState === "loading") return;

      const meta = extractTweetMeta(scopeRoot);
      if (meta.tweetId) btn.dataset.xmdTweetId = meta.tweetId;
      const mediaHints = gatherMediaHintsForClick(scopeRoot, mediaScopeRoot, meta.tweetId);

      setButtonState(btn, "loading");

      try {
        const res = await browser.runtime.sendMessage({
          type: "XMD_DOWNLOAD_TWEET",
          payload: {
            tweetId: meta.tweetId,
            account: meta.account,
            mediaHints
          }
        });

        if (res && res.ok) {
          if (meta.tweetId) downloadedIds.add(meta.tweetId);
          setButtonState(btn, "done");
          setTimeout(() => {
            if (btn.isConnected && btn.dataset.xmdState === "done") {
              setButtonState(btn, "downloaded");
            }
          }, 1500);
        } else {
          setButtonState(btn, "error");
          showToast(res?.error || "Could not download media from this post.", true);
          setTimeout(() => {
            if (btn.isConnected && btn.dataset.xmdState === "error") {
              const fallback = meta.tweetId && downloadedIds.has(meta.tweetId) ? "downloaded" : "idle";
              setButtonState(btn, fallback);
            }
          }, 2600);
        }
      } catch (err) {
        setButtonState(btn, "error");
        showToast(err?.message || "Extension communication error.", true);
        setTimeout(() => {
          if (btn.isConnected && btn.dataset.xmdState === "error") {
            const fallback = meta.tweetId && downloadedIds.has(meta.tweetId) ? "downloaded" : "idle";
            setButtonState(btn, fallback);
          }
        }, 2600);
      }
    });

    return wrap;
  }

  /**
   * Insert the download button right next to the Bookmark button (or before Share) inside `group`.
   */
  function injectIntoActionBar(scopeRoot, group, options = {}) {
    if (!group || group.querySelector(`.${BTN_MARKER_CLASS}`)) return;

    const anchors = options.anchors || getActionBarAnchors(group);
    if (!anchors) return;

    const { bookmarkAction, shareAction } = anchors;
    const wrap = buildDownloadButton(scopeRoot, {
      pillClass: getSiblingPillClass(anchors),
      mediaScopeRoot: options.mediaScopeRoot
    });

    if (shareAction && shareAction.parentElement) {
      const rightTray = shareAction.parentElement;
      if (bookmarkAction) {
        // Find the direct child of rightTray containing bookmarkAction
        let bookmarkTrayChild = bookmarkAction;
        while (bookmarkTrayChild.parentElement && bookmarkTrayChild.parentElement !== rightTray) {
          bookmarkTrayChild = bookmarkTrayChild.parentElement;
        }
        if (bookmarkTrayChild.parentElement === rightTray) {
          rightTray.insertBefore(wrap, bookmarkTrayChild.nextSibling);
          return;
        }
      }
      rightTray.insertBefore(wrap, shareAction);
      return;
    }

    if (bookmarkAction && bookmarkAction.parentElement) {
      bookmarkAction.parentElement.insertAdjacentElement("afterend", wrap);
    }
  }

  function syncExistingButton(scopeRoot, existingBtn, anchors) {
    if (!existingBtn) return;
    if (anchors) {
      const pill = existingBtn.querySelector(".x-engagement-pill");
      const targetPillClass = getSiblingPillClass(anchors);
      if (pill && pill.className !== targetPillClass) {
        pill.className = targetPillClass;
      }
    }
    const st = existingBtn.dataset.xmdState;
    if (st === "loading" || st === "done" || st === "error") return;
    const meta = extractTweetMeta(scopeRoot);
    if (meta.tweetId && existingBtn.dataset.xmdTweetId !== meta.tweetId) {
      existingBtn.dataset.xmdTweetId = meta.tweetId;
    }
    const targetState =
      meta.tweetId && downloadedIds.has(meta.tweetId) ? "downloaded" : "idle";
    if (st !== targetState) {
      setButtonState(existingBtn, targetState);
    }
  }

  function processAllTweets() {
    const locMatch = window.location.pathname.match(STATUS_PATH_RE);
    const modalTweetId = locMatch && locMatch[3] ? locMatch[2] : "";

    // 1. Standard timeline / profile / status <article> posts (and Media Viewer sidebar focal <article>)
    const articles = document.querySelectorAll("article");
    for (const article of articles) {
      const groups = article.querySelectorAll('[role="group"]');
      let mainGroup = null;
      let anchors = null;
      for (const g of groups) {
        if (g.closest("article") !== article) continue;
        const candidateAnchors = getActionBarAnchors(g);
        if (candidateAnchors) {
          mainGroup = g;
          anchors = candidateAnchors;
          break;
        }
      }
      if (!mainGroup) continue;

      const existing = mainGroup.querySelector(`.${BTN_MARKER_CLASS} .xmd-dl-btn`);
      if (existing) {
        syncExistingButton(article, existing, anchors);
        continue;
      }

      let { hasMedia } = collectMediaInfo(article, includeQuotedMedia);
      let mediaScopeRoot = null;
      if (!hasMedia && modalTweetId) {
        const parentDialog = article.closest('[role="dialog"]');
        if (parentDialog) {
          const articleMeta = extractTweetMeta(article);
          if (articleMeta.tweetId === modalTweetId) {
            hasMedia = true;
            mediaScopeRoot = parentDialog;
          }
        }
      }
      if (!hasMedia) continue;

      injectIntoActionBar(article, mainGroup, { anchors, mediaScopeRoot });
    }

    // 2. Photo/Media Lightbox Modal ([role="dialog"]) action bar(s) outside <article>
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (const dialog of dialogs) {
      const groups = dialog.querySelectorAll('[role="group"]');
      let hasDialogMedia = null;

      for (const group of groups) {
        if (group.closest("article")) continue;

        const anchors = getActionBarAnchors(group);
        if (!anchors) continue;

        const existing = group.querySelector(`.${BTN_MARKER_CLASS} .xmd-dl-btn`);
        if (existing) {
          syncExistingButton(dialog, existing, anchors);
          continue;
        }

        if (hasDialogMedia === null) {
          hasDialogMedia =
            Boolean(modalTweetId) || collectMediaInfo(dialog, true).hasMedia;
        }
        if (!hasDialogMedia) continue;

        injectIntoActionBar(dialog, group, { anchors });
      }
    }
  }

  const SCAN_THROTTLE_MS = 150;
  let scanTimer = null;

  function isOwnUiNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    return Boolean(
      node.id === "xmd-toast" ||
        node.classList?.contains(BTN_MARKER_CLASS) ||
        node.closest?.(`.${BTN_MARKER_CLASS}, #xmd-toast`)
    );
  }

  function hasRelevantMutation(mutations) {
    for (const m of mutations) {
      if (isOwnUiNode(m.target)) continue;
      if (m.addedNodes) {
        for (const n of m.addedNodes) {
          if (n.nodeType === Node.ELEMENT_NODE && !isOwnUiNode(n)) return true;
        }
      }
      if (m.removedNodes) {
        for (const n of m.removedNodes) {
          if (n.nodeType === Node.ELEMENT_NODE && !isOwnUiNode(n)) return true;
        }
      }
    }
    return false;
  }

  function scheduleScan() {
    if (scanScheduled || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (scanScheduled) return;
      scanScheduled = true;
      requestAnimationFrame(() => {
        scanScheduled = false;
        processAllTweets();
      });
    }, SCAN_THROTTLE_MS);
  }

  const observer = new MutationObserver((mutations) => {
    if (hasRelevantMutation(mutations)) {
      scheduleScan();
    }
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
    processAllTweets();
  }

  window.addEventListener("popstate", scheduleScan);
})();
