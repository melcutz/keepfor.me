# Browser Extension Store Listing Proposal (Issue #208)

**Status**: Proposal only. **Nothing was uploaded, submitted, or published to the Chrome Web Store or Mozilla Add-ons (AMO).** No store login or write API call was performed. Publishing waits for the repository owner's approval after review.

`browser-extension/manifest.json` keeps `"name": "Keepfor.me"` and `"description": "Save pages and articles to your Keepfor.me personal library"` unchanged (`"version": "0.3.2"`). The proposed manifest fields below are recorded here for a future store listing package update if the owner approves.

---

## 1. Current vs Proposed Values and Character Counts

| Field | Current Live Value | Proposed Value | Proposed Length | Applicable Limit(s) |
|---|---|---|---|---|
| **Store Name** | `Keepfor.me` (10 chars) | `Keepfor: Read Later & Save Articles` | **35 chars** | AMO: 45 chars; CWS: 75 chars |
| **Short Description / Summary** (`description-short.txt`) | `Save web pages and articles to your Keepfor personal library with one click.` (75 chars) | `Save articles and web pages to read later in your Keepfor personal library. One-click reading list with tags and offline queue.` | **127 chars** | CWS `manifest.json` `"description"`: 132 chars; AMO `summary`: 250 chars |
| **Proposed `manifest.json` `"name"`** (not yet applied) | `Keepfor.me` (10 chars) | `Keepfor: Read Later & Save Articles` | **35 chars** | AMO: 45 chars; CWS: 75 chars |
| **Proposed `manifest.json` `"description"`** (not yet applied) | `Save pages and articles to your Keepfor.me personal library` (58 chars) | `Save articles and web pages to read later in your Keepfor personal library. One-click reading list with tags and offline queue.` | **127 chars** | CWS: 132 chars |
| **Long Description Opening** (`description-long.txt` paragraph 1) | `Keepfor is your personal read-it-later library. The official browser extension lets you save articles, documentation, blog posts, and links with a single click.` (159 chars) | `Keepfor is your personal read-it-later library and reading list. Capture articles, documentation, blog posts, and web pages with a single click, whether you need an independent Pocket alternative, a distraction-free reading queue, or a home for imported browser bookmarks.` | **272 chars** | CWS Keyword Spam policy: max 5 repetitions per keyword; no keyword lists |

### Why These Exact Choices

1. **Name (`Keepfor: Read Later & Save Articles`, 35 chars)**:
   * Front-loads the brand `Keepfor` so it remains intact even when store search tiles truncate around ~35 characters.
   * Fits both AMO's 45-character cap (10 chars headroom) and Chrome Web Store's 75-character cap (40 chars headroom) without needing separate manifest names.
   * Targets the two highest-intent search phrases observed in store search results (`read later` and `save articles`).
2. **Short Description / Manifest Description (`127 chars`)**:
   * Uses a natural two-sentence pitch covering `save articles`, `web pages`, `read later`, `personal library`, `reading list`, `tags`, and `offline queue`.
   * Leaves 5 characters of headroom under Chrome's strict 132-character `manifest.json` `"description"` limit while doubling as AMO's `summary` (250-character limit).
3. **Long Description Opening (`272 chars`)**:
   * Naturally adds `reading list`, `independent Pocket alternative`, `reading queue`, and `imported browser bookmarks` without turning into a keyword list.
   * Keeps every non-stopword keyword (`save`, `library`, `click`, `articles`, `reader`, `tags`, `offline`, `queue`, `pocket`, `bookmarks`) at or below 5 total occurrences across all of `description-long.txt`, staying clear of Chrome's Keyword Spam threshold.
   * Deliberately avoids calling Keepfor a "bookmark manager" because Keepfor does not manage the browser's built-in bookmark bar or folders; it imports browser bookmark exports into the user's Keepfor library.

---

## 2. Keyword Choices and Store Search Evidence

JJ's keyword draft is due Dec 24, 2026 and had not been posted across the public repositories as of Dec 20, 2026. The keywords above are therefore derived from live public store search and autocomplete observations made on **Dec 20, 2026** (read-only public requests only):

* **Mozilla Add-ons (AMO) Autocomplete API** (`https://addons.mozilla.org/api/v5/addons/autocomplete/?q=...`, checked Dec 20, 2026):
  * `read later`: returns `Read Later`, `SaveForReadLater`, `Folio: Save Now, Read Later`, `Obsidian Simple Read Later`.
  * `save articles`: returns `ArchiveApp: Save articles`, `Save Article as TXT`, `RDLTR: Read Later - Save Articles & Links`.
  * `bookmark manager`: returns `Bookmark Manager`, `Bookmarks Manager and Viewer`, `Bookmark Manager Zero`.
  * `pocket alternative`: returns unrelated "Alternative" add-ons on AMO (showing `pocket alternative` is far stronger on Chrome Web Store than on AMO autocomplete).
* **Chrome Web Store Public Search** (`https://chromewebstore.google.com/search/...`, checked Dec 20, 2026):
  * `read later`: `Read Later`, `Read Later Tab`, `Inoreader: Read-later and RSS extension`.
  * `save articles`: `Read Later - Save Articles & Reading List`, `FetchMark - Save Articles to Read Later`, `Save My Article`, `Save Articles to Read Later - Pocket Alternative & Reader View Mode`, `Read Later Pro - Save articles to a reading list with reader mode`.
  * `bookmark manager`: `Bookmark Manager`, `Locker: Bookmark Manager & Sidebar with Incognito Support`, `Bookmark Manager and Viewer`, `Starmarks Bookmark Manager`, `Voltmark: Bookmark Manager & Quick Search`.
  * `pocket alternative`: `AI Web Clipper - Pocket Alternative, Save & Read Later`, `Save Articles to Read Later - Pocket Alternative & Reader View Mode`, `Marks: Pocket Alternative, Bookmark Manager & AI Read Later`, `Tuckaway - Save Articles & Read Later (Pocket Alternative)`, `Stashly: Save Articles & Read Later - Pocket Alternative`.

Across both stores, top results consistently pair their brand name with `Read Later` and `Save Articles` in the extension title, and on Chrome Web Store `Reading List` and `Pocket Alternative` appear frequently in search-matched titles and summaries.

---

## 3. Store Metadata Ownership: Manifest vs Dashboard

### Chrome Web Store (`odjbhbkhclblmfcbfpalabfbcabaejoi`)

* **Live observation (Dec 20, 2026)** from the public page `https://chromewebstore.google.com/detail/odjbhbkhclblmfcbfpalabfbcabaejoi`:
  * `<title>` is `Keepfor.me - Chrome Web Store` (matches `manifest.json` `"name"`).
  * `<meta name="description">` is `Save pages and articles to your Keepfor.me personal library` (matches `manifest.json` `"description"` word-for-word, **not** `browser-extension/store/description-short.txt`).
* **Official documentation**:
  * Manifest `name` (`https://developer.chrome.com/docs/extensions/reference/manifest/name`): maximum 75 characters; `"It is displayed in the following locations: Install dialog, Extension management UI, Chrome Web Store"`.
  * Manifest `description` (`https://developer.chrome.com/docs/extensions/reference/manifest/description`): maximum 132 characters; `"suitable for both the browser's Extensions page (chrome://extensions) and the Chrome Web Store"`.
  * Store listing tab (`https://developer.chrome.com/docs/webstore/cws-dashboard-listing`): `"This is where you can add information about your item that isn't included in the metadata of the manifest, such as a long description, screenshots, a promotional video, and links to related sites."`
  * Updating your item (`https://developer.chrome.com/docs/webstore/update`): `"If you're changing any code, the manifest, or other assets packaged with your extension, you must make a new zip file and upload the new package. Make sure you increment the version number."`
  * Listing requirements (`https://developer.chrome.com/docs/webstore/program-policies/listing-requirements`): forbids keyword spam (lists of keywords, unnatural repetition of the same keyword more than 5 times).
* **Conclusion for Chrome Web Store**:
  * **Name** and **Short Description** come from `manifest.json` (`"name"` and `"description"`), so updating them requires incrementing `manifest.json` `"version"` (e.g. `0.3.2`), rebuilding with `python3 scripts/build_extension.py --store`, uploading the new zip, and passing Chrome Web Store review.
  * **Detailed Description** (`description-long.txt`) is edited in the **Store listing** tab of the Chrome Web Store Developer Dashboard.
  * **What could not be verified without logging in**: Because no store login was performed, we did not inspect the live Chrome Web Store Developer Dashboard UI. Before bumping the manifest version, the owner should check the **Store listing** tab in the CWS Developer Dashboard to confirm Title and Short Description are indeed read-only / manifest-driven there (as documented) and have no per-field override.

### Mozilla Add-ons / AMO (`keepfor-me`)

* **Live observation (Dec 20, 2026)** from the public API `https://addons.mozilla.org/api/v5/addons/addon/keepfor-me/`:
  * `name["en-US"]` is `Keepfor.me`.
  * `summary["en-US"]` is `Save web pages and articles to your Keepfor personal library with one click.` (matches `browser-extension/store/description-short.txt` word-for-word).
* **Official documentation**:
  * MDN `manifest.json` `name` (`https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/name`): AMO accepts a maximum of 45 characters for a published extension name (Chrome Web Store: 75).
  * Mozilla Extension Workshop (`https://extensionworkshop.com/documentation/develop/create-an-appealing-listing/`): AMO `summary` is limited to 250 characters; `description` is separate and supports Markdown.
  * `addons-server` API docs (`https://addons-server.readthedocs.io/en/latest/topics/api/addons.html`): `"A submission that results in a new add-on will have metadata defaults taken from the manifest (e.g. name), but a submission that updates an existing listing will not use data from the manifest."` `PATCH /api/v5/addons/addon/(id|slug|guid)/` edits `name`, `summary`, and `description` directly.
* **Conclusion for Firefox AMO**:
  * **Name**, **Summary**, and **Description** for an existing AMO listing are all editable directly in the AMO Developer Hub listing editor without uploading a new `.zip` / `.xpi` package or bumping `manifest.json` `"version"`.
  * Updating `manifest.json` `"name"` and `"description"` on the next release is still recommended so local `about:addons` metadata matches the store listing.

---

## 4. Store-by-Store Change Plan

| Store | Field | Current Live Value | Proposed Value | How to Apply |
|---|---|---|---|---|
| **Chrome Web Store** | Name (`manifest.json` `"name"`) | `Keepfor.me` | `Keepfor: Read Later & Save Articles` | Update `manifest.json` in a future version bump (e.g. `0.3.2`), build `--store` zip, upload package + store review (owner to confirm no dashboard override exists) |
| **Chrome Web Store** | Short Description (`manifest.json` `"description"`) | `Save pages and articles to your Keepfor.me personal library` | `Save articles and web pages to read later in your Keepfor personal library. One-click reading list with tags and offline queue.` | Update `manifest.json` in the same package upload + store review |
| **Chrome Web Store** | Detailed Description | Current `description-long.txt` (0.3.1) | Updated `description-long.txt` (new opening paragraph) | Edit directly in CWS Developer Dashboard -> Store listing tab |
| **Firefox AMO** | Name | `Keepfor.me` | `Keepfor: Read Later & Save Articles` | Edit directly in AMO Developer Hub listing editor (no new package required) |
| **Firefox AMO** | Summary | `Save web pages and articles to your Keepfor personal library with one click.` | `Save articles and web pages to read later in your Keepfor personal library. One-click reading list with tags and offline queue.` | Edit directly in AMO Developer Hub listing editor (no new package required) |
| **Firefox AMO** | Description | Current `description-long.txt` (0.3.1) | Updated `description-long.txt` (new opening paragraph) | Edit directly in AMO Developer Hub listing editor (no new package required) |

---

## 5. Accuracy and Privacy Verification

Every product claim in the proposed copy maps directly to verified repository facts:

* **Read-it-later personal library & reading list**: `README.md` ("read-it-later and personal library application") and `PRODUCT.md` ("read-it-later and personal library application", unread/read/archived status tracking).
* **One-click save for articles, documentation, blog posts, and web pages**: `browser-extension/popup.js`, `browser-extension/background.js` (context menu + `Alt+S` shortcut), `browser-extension/manifest.json`.
* **Tags**: `browser-extension/popup.html` / `popup.js` (`#tags-input`), `browser-extension/sidepanel.js`.
* **Offline queue**: `browser-extension/lib/offline-queue.js` (`kfmOfflineQueue` in `chrome.storage.local`, auto-drain on `online`, popup/sidepanel/worker wakes).
* **Independent Pocket alternative & browser bookmark import**: `PRODUCT.md` explicitly positions Keepfor.me as an alternative to Pocket without any affiliation; `README.md` documents importing Pocket, Instapaper, Omnivore, and browser bookmark exports (Netscape HTML & CSV).
* **Full-text reader extraction, OAuth, self-hosted PAT mode, Chrome/Edge side panel (not Firefox)**: verified in `README.md`, `scripts/build_extension.py` (`build_firefox_manifest` strips `sidePanel` and `sidepanel.*`), and `browser-extension/lib/auth.js`.
* **Privacy wording**: The `Privacy First:` paragraph in `browser-extension/store/description-long.txt` and all disclosures in `browser-extension/store/privacy-practices.md` are **byte-identical** to `origin/main`.

---

## 6. Submission Status

* **No upload or submission performed**: Nothing has been uploaded, submitted, or published to the Chrome Web Store or Mozilla Add-ons (AMO).
* **Next step**: Once the repository owner reviews and approves this proposal, AMO fields can be updated in the Developer Hub listing editor immediately, and Chrome Web Store Detailed Description can be updated in the Store listing tab immediately; updating Chrome's Name and Short Description waits for the owner's go on a version-bumped package (`manifest.json`).
