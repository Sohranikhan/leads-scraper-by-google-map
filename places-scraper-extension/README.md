# Places Scraper Pro

A Chrome Extension (Manifest V3) that extracts business listing data from Google Maps search results pages and exports it to CSV or sends it to a webhook/API endpoint.

## Installation (Load Unpacked)

1. Download or clone this folder.
2. Open Chrome and navigate to `chrome://extensions`.
3. Toggle **Developer mode** on (top-right corner).
4. Click **Load unpacked**.
5. Select the `places-scraper-extension` folder.
6. The Places Scraper Pro icon will appear in your toolbar. Pin it for easy access.

## How to Use

### 1. Open Google Maps search results
Navigate to a Google Maps search results page, e.g. `https://www.google.com/maps/search/coffee+shop+in+seattle`.

### 2. Choose scraping scope
Click the extension icon to open the popup:
- **Current page only** — scrapes only the listings currently visible in the left-hand results panel.
- **All pages** — auto-scrolls the results panel to load more listings via Google's lazy-loading, collecting data until no new results appear or the max-results cap is reached.

### 3. Set a max results cap (optional)
Enter a number (e.g. 200) to stop scraping after that many listings. Set to 0 for no cap.

### 4. Start scraping
Click **Start Scraping**. The progress indicator and counter update live as listings are collected.

### 5. Export to CSV
Once you have data, click **Export to CSV**. A file named `places-export-YYYY-MM-DD-HHmm.csv` will download. The CSV includes a UTF-8 BOM for Excel compatibility and properly escapes commas, quotes, and newlines.

### 6. Send to a webhook/API
- Enter your endpoint URL (e.g. a Zapier/Make webhook, HubSpot API, Pipedrive API, or any custom endpoint).
- Add optional headers (one per line, `key: value`) for authentication, e.g.:
  ```
  Authorization: Bearer YOUR_TOKEN
  X-Custom-Header: value
  ```
- Choose the HTTP method (POST by default).
- Toggle **Auto-send each new record as scraped** for streaming mode, or leave it off to send the full batch when you click **Send Now**.
- Your webhook URL, headers, and method are saved in `chrome.storage.local` so you don't re-enter them next time.

### 7. Status log
The bottom of the popup shows a running log of scraping, export, and webhook events with success/error indicators.

## Data Fields Extracted

| Field | Description |
|-------|-------------|
| `business_name` | Business name |
| `category` | Category / type |
| `rating` | Star rating (e.g. 4.5) |
| `review_count` | Number of reviews |
| `address` | Full address |
| `phone` | Phone number |
| `website` | Website URL |
| `maps_url` | Google Maps place URL |
| `place_id` | Google Maps place ID (used for deduplication) |
| `latitude` | Latitude (derived from URL if present) |
| `longitude` | Longitude (derived from URL if present) |
| `hours` | Hours (if visible) |

## Webhook Payload Format

The payload is a JSON array of objects:

```json
[
  {
    "business_name": "Example Cafe",
    "category": "Coffee shop",
    "rating": "4.5",
    "review_count": "123",
    "address": "123 Main St, Seattle, WA",
    "phone": "+1-206-555-0100",
    "website": "https://example.com",
    "maps_url": "https://www.google.com/maps/place/...",
    "place_id": "0x...",
    "latitude": "47.6062",
    "longitude": "-122.3321",
    "hours": "Open 24 hours"
  }
]
```

## CRM Integration

Most CRMs accept inbound webhooks or have a "custom webhook" trigger in Zapier/Make:
- **HubSpot**: Use a custom webhook in a workflow.
- **Pipedrive**: Use the API with an `api_token` header.
- **Zoho / Salesforce**: Use Zapier/Make as an intermediary.
- **Zapier/Make**: Create a "Catch Hook" trigger and paste the webhook URL here.

The generic POST + custom headers design works with any of these without extension changes.

## Architecture

- `manifest.json` — Manifest V3 config, permissions, content script registration.
- `content-script.js` — DOM scraping logic + auto-scroll with stall detection. Sends records to the background via `chrome.runtime.sendMessage`.
- `background.js` — Service worker: stores records in `chrome.storage.session`, generates CSV, handles webhook `fetch()` with retry-once-on-failure.
- `popup.html / popup.css / popup.js` — The extension UI.
- `icons/` — Placeholder icons (16, 48, 128 px).

## Selector Maintenance

Google Maps' HTML class names are obfuscated and change frequently. The content script uses `aria-label`, `role` attributes, and structural patterns where possible, but **selectors may need periodic maintenance** when Google updates its UI. If extraction stops working, update the selector helpers in `content-script.js` (see the `SELECTORS` section and `parseListing` function).

## CORS & Webhook Limitations

The webhook `fetch()` runs from the background service worker, which is subject to the extension's `host_permissions`. Google Maps domains are pre-permissioned. For other domains, the manifest includes `optional_host_permissions` for `https://*/*` and `http://*/*` — Chrome will request these at runtime. If the target endpoint returns CORS errors or a non-2xx status, the popup will surface the HTTP status code and error message.

## Disclaimer

Scraping Google Maps listings may be subject to Google's Terms of Service. Automated or bulk extraction of data from Google Maps can conflict with those terms depending on how the data is used (e.g., commercial resale, large-scale automated collection). **You are responsible for compliant use of this extension.** This tool is provided for educational and personal-research purposes. If you plan to use scraped data commercially or at scale, consult a lawyer for guidance on applicable terms and laws.

This extension is not affiliated with, endorsed by, or sponsored by Google.
