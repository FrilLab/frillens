# Motion thumbnails — GIF and SVG only

Static assets stay static. Verified GIF and simple declarative SVG thumbnails can
play automatically while visible, without hover. Model/texture/font thumbnails
and APNG/WebP/AVIF grid behavior are unchanged.

GIF playback uses the exact locally acquired Blob after every admitted frame
has decoded with the existing bounded ImageDecoder path. Automatic admission
is limited to 256 KiB, 60 frames, 1,024 pixels per dimension and 4 million
aggregate frame pixels; these are preview limits, not download limits.
SVG motion uses a small, audited declarative subset, including captured
numeric motion (100ms minimum), no live website scripts or external resources.
CSS-only animations and complex effects fall back to a static snapshot.
Hidden single-stroke SVGs receive a validated poster only when the original
is fully blank and the recovered preview is nonblank. Original files and
export behavior are unchanged.

A per-view budget retains at most 24 motion sources / 4 MiB and admits at most
four simultaneous players / 8 million aggregate frame pixels. Browser native
decoder/GPU allocation is not exactly represented by these estimates.
Only visible cards in a visible view play; filtering, details, batch activity,
unmount and reduced-motion preference stop playback. Object URLs are revoked
on release. Static previews remain available when admission fails.
No new dependencies or permissions. Browser QA must establish real playback,
stop/resume and bounded resource behavior.
