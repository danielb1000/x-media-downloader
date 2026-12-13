# X Media Downloader

A lightweight Firefox Manifest V3 extension that adds a native-style download button next to Bookmark (and Share in the Media Viewer) on X (Twitter) to save original-resolution images, GIFs, and highest-bitrate MP4 videos.

## Features

- **Native UI integration**: Matches X's engagement bar sizing across timeline posts, focal detail posts, and the Media Viewer lightbox, with visual states for idle, downloading, downloaded, and error.
- **Best available quality**:
  - Photos are upgraded to `name=orig` in their original format.
  - Videos and GIFs pick the highest-bitrate MP4 variant.
  - Multi-media posts (including 4+ image carousels) resolve all attached media items.
- **Multi-layer resolution**: Captures media metadata from X's API/SSR responses via `webRequest.filterResponseData`, falls back to X's public syndication endpoint when needed, and uses DOM hints as a final fallback for protected posts.
- **Persistent downloaded history**: Marks already-downloaded posts across sessions (with a **Reset marks** action in the popup).
- **Configurable downloads** (via toolbar popup):
  - Custom subfolder inside your browser's `Downloads` folder (default: `X Media`)
  - Filename pattern using `{account}`, `{tweetId}`, `{index}`, `{date}`, and `{mediaKey}` (default: `{account}_{tweetId}_{index}`)
  - Option to also save video/GIF thumbnails
  - Option to include media from quoted posts

## Requirements

- Firefox **127.0+** (uses MV3 `browser_specific_settings.gecko` and Firefox's `webRequestFilterResponse` API)

## Installation (Local Development)

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**.
3. Select `manifest.json` from this repository.

## Packaging for Firefox / AMO

Package the extension files at the archive root (with forward-slash paths and excluding `.git` or existing archives):

```powershell
python -c "import zipfile; files=['manifest.json','background.js','content.js','content.css','popup.html','popup.js','icons/icon_48.png','icons/icon_128.png']; zf=zipfile.ZipFile('x-media-downloader.zip','w',zipfile.ZIP_DEFLATED); [zf.write(f,f) for f in files]; zf.close()"
```

## Permissions & Privacy

- `downloads`: Save media files to your Downloads folder.
- `storage`: Store extension preferences and the local list of downloaded post IDs.
- `webRequest`, `webRequestBlocking`, `webRequestFilterResponse` + X/`twimg.com` host permissions: Read tweet media metadata locally from X responses and download media/syndication data directly.
- No telemetry or external servers are used (`data_collection_permissions.required: ["none"]`).

## Project Structure

- `manifest.json` — Extension manifest (MV3, Gecko settings, permissions)
- `background.js` — Network response indexing, syndication/DOM fallback resolution, and download orchestration
- `content.js` / `content.css` — Engagement bar button injection, state syncing, and toast notifications
- `popup.html` / `popup.js` — Settings popup UI
- `icons/` — Toolbar and add-on icons
