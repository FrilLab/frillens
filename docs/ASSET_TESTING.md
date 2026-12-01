# Asset Explorer browser checks

Use a local test page with synthetic or openly licensed PNG/JPEG/WebP/AVIF/GIF and static SVG files, duplicate image URLs, an inline SVG, an image served with a query string and an unsupported or active SVG. Keep DevTools open before page load. Run the documented checks and load the unpacked build.

- Start: network image GET metadata, DOM/CSS references and validated inline SVG in the current document appear. Search and All/Images/GIF/SVG filters work; duplicate URLs are collapsed. Query strings are not displayed.
- Select: only the selected response body is read; the raster or supported static SVG is displayed in a local image element. GIF animates. Dimensions appear after decoding. Download preserves returned bytes with safe filename and no new request.
- Unsupported content, script/event-bearing SVG, external-reference SVG, partial response, missing body and oversized asset are not downloadable. Supported static inline SVG is discoverable and its code is selectable text. Blob/data URLs remain out of scope.
- Stop/navigation/timeout clear the list and preview; late callbacks cannot repopulate the session. Reopen and start again. With Network Preserve log enabled, older document entries should not appear.
- Inspect manifest and permissions: no host/debugger/content script/background collection. Test light/dark theme, keyboard focus and en/ko/ja.

Record actual Chrome version, cases exercised and outcomes on the PR. This is a manual test plan, not evidence that it has been run.

## DOM/CSS checks

- Add img with srcset/currentSrc, a video poster, CSS background-image with multiple URL layers and ::before/::after backgrounds. Verify matching network entries receive source labels rather than duplicates; a known-extension URL without recorded content is metadata only.
- Insert a new synthetic SVG or CSS background after Start, click Scan DOM, confirm discovery and deduplication. Inline SVG source is selectable text, not injected markup. SVG with scripts, external references or unsupported attributes is excluded.
- Verify limits and stop/navigation cleanup; inspect the Network panel to confirm no request replay. Test same-origin and cross-origin iframe/Shadow DOM cases as documented unsupported DOM scope.
