# Asset Explorer browser checks

Use a local test page with synthetic or openly licensed PNG/JPEG/WebP/AVIF/GIF and static SVG files, duplicate image URLs, an inline SVG, an image served with a query string and an unsupported or active SVG. Keep DevTools open before page load. Run the documented checks and load the unpacked build.

- Start: only image GET metadata in the current document appears. Search and All/Images/GIF/SVG filters work; duplicate URLs are collapsed. Query strings are not displayed.
- Select: only the selected response body is read; the raster or supported static SVG is displayed in a local image element. GIF animates. Dimensions appear after decoding. Download preserves returned bytes with safe filename and no new request.
- Unsupported content, script/event-bearing SVG, external-reference SVG, partial response, missing body and oversized asset are not downloadable. Inline SVG and blob/data URLs are out of scope for this first network slice.
- Stop/navigation/timeout clear the list and preview; late callbacks cannot repopulate the session. Reopen and start again. With Network Preserve log enabled, older document entries should not appear.
- Inspect manifest and permissions: no host/debugger/content script/background collection. Test light/dark theme, keyboard focus and en/ko/ja.

Record actual Chrome version, cases exercised and outcomes on the PR. This is a manual test plan, not evidence that it has been run.
