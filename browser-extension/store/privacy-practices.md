# Privacy Practices Disclosure and Justification

This document provides complete answers and disclosures for review on the Chrome Web Store Developer Dashboard and Mozilla Add-ons (AMO).

## Single Purpose

The single purpose of the Keepfor browser extension is to allow users to save web pages, articles, and links to their personal Keepfor read-it-later library.

## Permission Justifications

### Core Install-Time Permissions

* **activeTab**
  Justification: Required to read the URL and title of the active tab when the user invokes the extension action popup or presses the Alt+S keyboard shortcut to save the current page.

* **storage**
  Justification: Required to store authentication state, OAuth tokens, and user configuration locally in chrome.storage.local on the user's device so that credentials are kept on this device and users do not need to sign in every time the popup opens. A short local queue of pending saves (URL, title, tags) is also kept in chrome.storage.local (`kfmOfflineQueue`) until saved. None of this data is synced across devices.

* **contextMenus**
  Justification: Required to add a "Save to Keepfor" right-click menu item, allowing users to save links and pages directly from the context menu.

* **identity**
  Justification: Required to perform the standard OAuth 2.1 authorization flow via chrome.identity.launchWebAuthFlow, enabling one-click sign-in to the user's Keepfor server.

* **sidePanel** (Chrome only)
  Justification: Required to display the extension's side panel view, allowing users to manage open tabs and review library links side-by-side with web content. Omitted in Firefox packages.

### Optional Runtime Permissions

* **tabs** (Optional permission)
  Justification: Requested only at runtime when the user explicitly uses the side panel tab manager to view and batch-save their currently open tabs. Not requested at install time.

* **history** (Optional permission)
  Justification: Requested only at runtime when the user explicitly searches their browsing history in the side panel to find and save recently visited links. Not requested at install time.

### Host Permissions

* **https://app.keepfor.me/\***
  Justification: The default Keepfor production API endpoint. Required to verify credentials and send saved links to the user's Keepfor library.

* **optional_host_permissions (https://\*/\*, http://\*/\*)**
  Justification: Requested at runtime only if the user configures a custom self-hosted Keepfor instance (such as a private server domain) in the settings dialog.

## Data Use Disclosures

### What Data Is Collected and Sent

1. **Website URLs and Content Metadata**: When the user explicitly saves a page, link, or tab, only the page URL and the user's chosen tags are sent in OAuth mode (no title, no notes field exists). In self-hosted PAT mode, the extension sends the URL, user's chosen tags, and the optional page title. No notes field exists and no notes are sent.
2. **Browsing Activity and Tabs**: Browsing history and open tabs are never monitored or collected automatically. Tabs and history are only read locally after the user grants the optional permission at runtime and specifically uses the side panel bulk management feature; what is saved is strictly the specific URLs the user selects.
3. **Authentication Information**: OAuth tokens and user configuration are stored locally on the user's device (chrome.storage.local, never synced) and sent exclusively in authorization headers to the user's designated Keepfor server. No data is sent to third parties.

### Where Data Is Sent

All network traffic is directed exclusively to the user's designated Keepfor server (https://app.keepfor.me by default, or the user-configured self-hosted endpoint). No data is sent to third-party endpoints, analytic services, or advertising platforms.

### Prohibited Uses and Certifications

* **No Data Sold**: User data is never sold, transferred, or rented to data brokers or third parties.
* **No Advertising or Marketing**: Data is never used or transferred for advertising, marketing, or personalized promotion.
* **No Credit Assessment**: Data is never used for lending, creditworthiness, or scoring purposes.
* **No Remote Code**: The extension contains no remote code execution (no eval, no new Function, no remote script tags, and no remote script imports). All logic is bundled locally in the extension package.
* **No Analytics or Trackers**: The extension contains no tracking pixels, telemetry probes, or analytics libraries.

## Certification Statement

The developer certifies that:
1. The extension adheres to the Chrome Web Store Developer Program Policies, Mozilla Add-on Policies, and the Limited Use Requirements.
2. The collection and use of data is limited to providing and improving the single purpose of the extension as described above.

## Privacy Policy URL

https://app.keepfor.me/privacy
