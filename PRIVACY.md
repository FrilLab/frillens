# Privacy

This policy describes the unpublished Asset Explorer development version.

When the user explicitly starts inspection in the DevTools panel, FrilLens examines image request metadata from the inspected tab's current document and subsequent requests. It also scans the top document's image and computed CSS background references and bounded static inline SVG markup when started or manually rescanned. It temporarily retains up to 200 displayed assets, 200 additional unmatched DOM references, URL deduplication keys, projected metadata, opaque DevTools response readers and validated inline SVG source (at most 1 MiB total) in memory only. File names exclude query strings and fragments. FrilLens does not read request headers, cookies, request bodies or unrelated browsing history. It does not request host access or replay network requests.

Selecting a network asset reads its existing response body through DevTools for local validation and preview. Inline SVG is validated when collected, shown as an image and selectable source text only; no captured markup is executed. Download is a separate explicit action for resources the user has permission to save. Stopping, navigation, panel destruction or a 10-minute timeout clears inspection data and revokes preview URLs. Files explicitly downloaded by the user are not deleted.

No account, analytics, remote transmission or persistent browsing storage is used. Future permissions and data handling changes require documentation and review before release.

Questions: [repository issues](https://github.com/FrilLab/frillens/issues). Do not post private data.
