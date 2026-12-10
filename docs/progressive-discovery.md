# Progressive discovery (phase 1)

- Separate catalog metadata capacity from binary acquisition, verification, rendering and OPFS budgets.
- Remove the 30-model and 100-font per-category gates. Keep a 1,000-candidate metadata ceiling, 512 Ki URL-character budget, and independent lifetime identity admission (4,096 identities / 2 Mi characters) to prevent endless rejection/retry cycles.
- Continue image and picture discovery in bounded 3,000-element observer slices. Stop clears pending continuation and navigation retains the existing document-scope checks.
- Distinguish initial DOM coverage, continuing image discovery, and metadata capacity in the UI. The initial computed-style/SVG/frame scan remains bounded. This is not yet a full resumable CSS/inline SVG traversal or virtualized grid.
- Existing binary size, verification, download security, concurrency and storage policies remain unchanged. No dependency or permission changes.
