# Progressive discovery

## Discovery and resource boundaries

- Catalog metadata is independent of binary acquisition, verification, rendering and OPFS budgets.
- The metadata snapshot has a 2 MiB estimated record/URL budget (512 bytes per record plus two bytes per URL character), a 512 Ki URL-character cap and a 4,096-record backstop. These are accounting estimates, not measurements of browser heap use.
- Distinct HTTP candidate identities have a separate lifetime budget (4 MiB estimated / 4,096 identities). Rejected candidates remain excluded until explicit rescan; their count no longer shares the active asset limit.
- Observed resources retain priority over unrequested responsive variants. The parser enforces the same metadata accounting at the untrusted bridge.

## Scan scheduling

- Popup and side-panel initial scans yield every 128 elements or roughly 8 ms, with a total bound of 24,000 elements or 5 seconds. This includes computed styles, inline SVG collection, open shadow roots and accessible frames. Legacy synchronous callers retain the 3,000-element limit.
- The image observer continues in bounded 3,000-element slices; no response bodies are read during observation.
- Existing inline SVG byte/style/result limits and frame/origin constraints remain. Live mutation observation still covers images and picture sources, not arbitrary CSS or inline SVG changes.
- The UI distinguishes partial initial coverage, continuing image discovery and metadata capacity. No permissions, binary validation, download trust, worker or OPFS policies were changed.

## Grid windowing

- A measured, row-based window mounts visible rows plus 600 px of overscan. Card keys are stable across filtering and sorting; measured heights are invalidated when the column width changes.
- Focused, selected and active quick-action cards stay mounted while scrolling. Selection and archive membership remain based on the entire filtered catalog, not the rendered window.
- Small lists retain the CSS grid layout and keep all cards mounted. The semantic region contains the existing focusable card controls; actual Chromium layout and operation regression checks remain required.
