# Store Listing Information and Submission Guide

This file provides store listing details and instructions for the repository owner to submit the extension to the Chrome Web Store and Mozilla Add-ons (AMO).

> **Current Status**: All packages and store assets have been prepared and validated locally. Nothing has been published or submitted to any store.

## Extension Metadata

* **Name**: Keepfor.me
* **Summary (Short Description)**: Save web pages and articles to your Keepfor personal library with one click.
* **Category**: Productivity / Tools
* **Primary Language**: English
* **Homepage / Support URL**: https://keepfor.me
* **Privacy Policy URL**: https://app.keepfor.me/privacy
* **Version**: 0.3.0

## Chrome Web Store Submission Instructions

1. **Build the Package**:
   Run the build script to produce the deterministic Chrome package:
   ```bash
   python3 scripts/build_extension.py --out dist/extension
   ```
   This generates `dist/extension/keepfor-chrome-0.3.0.zip`.

2. **Open the Developer Dashboard**:
   Navigate to the Chrome Web Store Developer Dashboard and sign in with your developer account.

3. **Upload Item**:
   Click "Add new item" and upload `keepfor-chrome-0.3.0.zip`.

4. **Store Listing Tab**:
   * Set Title to "Keepfor.me".
   * Copy Short Description from `browser-extension/store/description-short.txt`.
   * Copy Detailed Description from `browser-extension/store/description-long.txt`.
   * Set Category to "Productivity".
   * Upload Icon: `browser-extension/store/icon-128.png` (128x128 PNG).
   * Upload Screenshots: Upload the 1280x800 screenshots from `browser-extension/store/chrome/`:
     - `screenshot-1-signed-in.png`
     - `screenshot-2-saved.png`
     - `screenshot-3-already-in-library.png`
     - `screenshot-4-offline-queue.png`
     - `screenshot-5-signed-out.png`

5. **Privacy Practices Tab**:
   * Single Purpose: Copy from `browser-extension/store/privacy-practices.md`.
   * Permission Justifications: Copy the justifications for activeTab, storage, contextMenus, identity, and sidePanel from `privacy-practices.md`.
   * Data Usage Disclosures: Check "Authentication information" and "Web history / Website content" as documented in `privacy-practices.md`.
   * Certify adherence to Developer Program Policies and Limited Use Requirements.

6. **Submit for Review**:
   Click "Submit for Review".

## Mozilla Add-ons (AMO) Submission Instructions

1. **Build and Lint the Package**:
   Run the build script to produce the Firefox package:
   ```bash
   python3 scripts/build_extension.py --out dist/extension
   ```
   This generates `dist/extension/keepfor-firefox-0.3.0.zip`.

   Optionally verify with the official web-ext linter:
   ```bash
   npx --yes web-ext lint --source-dir <unzipped-dir>
   ```

2. **Open the Developer Hub**:
   Navigate to Mozilla Add-ons Developer Hub (addons.mozilla.org) and sign in.

3. **Submit a New Add-on**:
   * Click "Submit a New Add-on".
   * Choose distribution channel: "On this site" (Listed).
   * Upload `keepfor-firefox-0.3.0.zip`.
   * Source Code: Select "No" (all JavaScript and CSS is provided as unminified, human-readable source code directly in the zip).

4. **Listing Details and Data Disclosure**:
   * Fill in name, summary, and full description from the store text files.
   * Upload icon (`icon-128.png`) and the 1280x800 screenshots from `browser-extension/store/firefox/` (Firefox does not include the Chrome/Edge side panel):
     - `screenshot-1-signed-in.png`
     - `screenshot-2-saved.png`
     - `screenshot-3-already-in-library.png`
     - `screenshot-4-offline-queue.png`
     - `screenshot-5-signed-out.png`
   * Provide the support URL (https://keepfor.me) and privacy policy URL (https://app.keepfor.me/privacy).
   * In data collection disclosures, declare `authenticationInfo` (OAuth tokens and PATs) and `browsingActivity` (saved page URLs and titles when user saves) matching manifest `data_collection_permissions`.

5. **Submit**:
   Review the validation report and submit the add-on for signing and publication.
