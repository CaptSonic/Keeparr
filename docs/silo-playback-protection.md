# Silo playback protection for shared Plex files

In **Settings → Connections → Silo**, enter the URL reachable from Keeparr and a
Silo account API key owned by an administrator with `admin:monitor:read`.
Run **Test Silo**, enable direct playback protection and save. This requires
Silo's native API v2 with playback history enabled. No filesystem-path or
playback-control permission is needed. Plex remains the inventory, login and
Plex playback-provider configuration used by Keeparr.

Optional: enter the Silo server UUID from Tracearr using the existing Tracearr
connection. This is not the selected Plex UUID. Both sources are read when
configured. A recent observation from either source protects a title; failure
or incomplete data from a required source is not evidence of inactivity.

Keeparr resolves Silo observations through the Silo catalog and matches external
IMDb/TMDB/TVDB identifiers to the Plex inventory. It resolves episodes to their
series, does not match by title, does not merge accounts, and does not import Silo
history into Plex watch statistics. An unresolved video observation can block
the whole shared-file check. If Silo cannot supply the relevant history, an
empty stream list is not a substitute.

While this feature is enabled, Maintainerr is preview-only and Keeparr pauses
Sonarr follow-up deletion. Keeparr cannot pause Maintainerr itself: check and
pause any external deletion handlers and review already queued titles before
enabling this feature. Keeparr checks playback before archive preparation and
again before sending the file deletion to Sonarr. There is no cross-server lock
that prevents playback starting after the last check. If the final check blocks
the deletion, Keeparr restores acknowledged monitoring changes only if fresh
Sonarr reads still match the prepared state. It verifies the restoration.
If restoration cannot be confirmed, or the delete outcome is unknown, the
archive run requires review and blocks another execution for that series.
Check the audit history and actual file and monitoring state in Sonarr; Keeparr
does not automatically repeat deletion or clear a review block.
In the archive audit history, **Inspect Sonarr state** compares the recorded
file IDs and original monitoring flags against fresh Sonarr reads. A file ID
not listed by Sonarr does not prove that the file is absent on disk. Older runs
without recorded target identity require manual inspection.

On Keeparr startup, interrupted archive runs become review-required without
replaying any Sonarr requests. Their last recorded phase and evidence are
preserved. **Active archive locks** lists all active and review-required runs
separately from the 50-entry audit history, even when the live dashboard is
unavailable. The list and Sonarr inspection do not release locks.