# Privacy — FrilLens

FrilLens is a visual web asset inspection and export tool for raster images, SVG, animated images, models, textures/materials, fonts and image sequences. It does not require an account and has no analytics or application backend.

FrilLens uses and transfers user data only for its disclosed inspection and user-requested export functions, in accordance with the Chrome Web Store User Data Policy, including the Limited Use requirements. It does not sell data, use it for advertising or creditworthiness, or send inspection data to a FrilLens server.

Questions: [repository issues](https://github.com/FrilLab/frillens/issues). Do not post private data; follow [SECURITY.md](SECURITY.md) for confidential security reports.

## What is accessed and why

When the user turns detection ON for a supported HTTP(S) tab, FrilLens inspects observable DOM and CSS references, accessible same-origin frames, open shadow roots, inline SVG, bounded Data/Blob URLs, suitable Resource Timing metadata, and declared responsive/lazy image candidates. Cross-origin frames, closed shadow roots, cookies, arbitrary network response bodies, and browser history databases are not inspected. No automatic scrolling or guessed URL enumeration is performed.

While detection is ON and a FrilLens view is open, the Colors category reads computed color styles from rendered elements in the same document, including accessible same-origin frames and open shadow roots. It keeps aggregated color values, the CSS property they apply to, usage counts and the names and color values of CSS custom properties. To link a variable to a color, it checks style rules the page already makes readable; rule text, selectors, page text, element identity and source URLs are not returned to the extension. It requests no stylesheet or other resource. Page-side color data is released on OFF, navigation or expiry, or about 15 seconds after the last view closes, and is not stored. Copying or exporting colors happens only on a user action.

Local metadata may include the active page URL, observed source URLs (including query parameters), format, size, dimensions, font details, image alt text, titles, accessibility labels, captions, nearby card/heading text and page heading. These are used to identify, group, name, and inspect visual assets. Bounded inline SVG style and animation information may be reconstructed locally. Skipped frame and partial scan information is available in the help tooltip.

The isolated-world observer retains bounded URL metadata in the enabled document for up to 30 minutes and does not itself make network requests. Discovery uses estimated metadata budgets rather than the former fixed 200-item limit (2 MiB estimated snapshot budget, 512 Ki URL-character limit, 4,096-record safety ceiling, and separate bounded session identity history). Initial progressive DOM scanning is limited by time and element budgets. These estimates are not browser heap measurements. Reopening/refreshing an enabled view or navigating within the same authorized origin can renew observation; cross-origin navigation requires new activation.

## Permissions and user control

- activeTab and scripting: obtain temporary access to the current tab via the toolbar action and run bundled, read-only discovery/acquisition functions.
- sidePanel: display the same inspector beside the webpage.
- downloads: save user-requested originals and exports, and monitor only their Chrome download IDs.
- storage: retain bounded detection intent and tab scope, preview preferences, handoff metadata, scoped binary reports, source digests and download operation records (including file display names and progress) in Chrome session storage. No asset bodies are stored there.
- Optional HTTP(S) host patterns: only request an exact observed external resource host (`http://host/*` or `https://host/*`) on an explicit user gesture after ordinary credentialless CORS acquisition fails. Eligible failed observations are grouped by readable hostname (without exposing paths, signed query parameters, or tokens) in the compact awaiting-access host permission control, including when Safe mode is enabled. Existing Chrome grants are reused automatically only while detection is ON for the current authorized document, and newly approved hosts automatically reverify eligible observed assets from that host through the existing bounded queue without rescanning the page. When the tab URL is unavailable, use the toolbar action for `activeTab` access; FrilLens does not request an all-sites grant. Chrome's persistent optional host grants are distinct from FrilLens's document-scoped ON authorization: when detection is OFF, FrilLens does not acquire assets even if Chrome retains a host grant. Users can inspect and revoke granted optional host permissions directly from the overflow menu's Manage host access control or in Chrome extension settings.

OFF clears active-tab detection intent, scope, and pending inspection state. Closing a view releases its previews and memory. Navigation and tab removal invalidate relevant scope/records. Revoking an optional external asset host permission cancels dependent in-flight reads and updates acquisition availability for unverified assets on that host without misrepresenting previously validated bytes as unsafe; revoking the active page's own access reconciles detection intent. Download operation history may remain in the session until cleared in the Downloads panel or the browser session ends. Chrome manages downloaded files and permission retention.

## Resource requests and local processing

After ON, automatic verification and thumbnail queues may make bounded requests for eligible observed resources, including declared image variants, fonts, models and textures. Verification can run independently of mounted thumbnails. Source requests use credentialless fetch with referrers omitted and programmatic redirects rejected; authorized reads reuse existing access or ordinary CORS. Blob acquisition reads the observed local Blob in its document without an HTTP request. No new host access is requested automatically.

The extension uses local validated Blob or derived PNG previews, not unrestricted remote image elements. Raster, SVG, font, model and texture processing runs locally using bundled code, Workers and packaged WASM/decoder modules. No remote executable code or decoder is fetched. SVG scripts and unsafe references are rejected or sanitized for derived exports; model dependencies are bounded and resolved from eligible observed sources. Font previews use script-disabled isolated documents.

Memory, decoded dimensions, pending reads, concurrency, time and storage are bounded. Large model inspection and raster previews can stage the response in temporary files in the extension's origin-private file system (OPFS). A shared origin-wide lock and quota checks bound staging; files are removed after processing, with abandoned files cleaned on startup or a subsequent staging operation. Abrupt shutdown can leave a temporary file until cleanup runs. There is no persistent source cache by design. Reduced raster thumbnails and sampled model previews are local derived output, not proof of a later independent URL response.

## Downloads and output

Verified exports and ZIP entries are validated locally. User-selected ZIP output may use a browser-managed writable destination, finalized on success and aborted on failure or cancellation. Chrome-managed original downloads are distinct: an explicitly requested unverified original may make a new HTTP(S) request using browser-managed cookies and redirects, subject to Chrome and website access controls. FrilLens does not read or store cookies or supply custom authentication headers. The extension never accepts Chrome's dangerous-download warnings or automatically opens files. Explicit open-original actions may navigate to the source site in a new tab. Only save or share assets you have permission to use.

## Optional Google Lens search

Only after a user chooses reverse image search and confirms the exact displayed source URL does FrilLens open Google Lens with that URL. Direct submission is limited to eligible query-free HTTPS URLs on ordinary hostnames with default ports; local/IP hosts and unsuitable URLs use Google Images for manual upload instead, with no URL or bytes submitted by FrilLens. This heuristic cannot establish that a URL is public: paths may contain private information, so users must confirm that sharing is permitted. Google may fetch the image and retain the submitted URL under its own privacy policy. FrilLens does not automatically upload image bytes, collect search results, store search history or request Google host access.

## Retention and release review

Processing data and previews are held in local memory or temporary staging files; session coordination data is bounded and stored locally. User-selected downloads remain under the user's control. No data is sold or transferred to a FrilLens backend. This disclosure must remain synchronized with the public product's actual behavior and store disclosures.
