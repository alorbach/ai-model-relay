# Shared render storage budget

The HTTP server coordinates upload payloads and Blender artifact workspaces with
one reservation ledger. Its default allowance is **50 GiB** and its default
retention is **24 hours**. These are payload reservations; headers, metadata,
filesystem allocation overhead and Docker tmpfs memory are additional resources.
The existing per-upload, per-owner, per-workspace and per-job limits still apply.

Local settings persist the following independent of Blender resource profiles:

```json
{
  "blender": {
    "storage": {
      "max_total_bytes": 53687091200,
      "retention_ms": 86400000
    }
  }
}
```

`max_total_bytes` accepts 1–4096 GiB in whole GiB steps. `retention_ms` accepts
1 hour–30 days in whole hour steps. Public settings expose the validation bounds
as `blender_storage_bounds`. Resource profile changes preserve these values.
The explicit operator upload `ttlMs` option/environment setting, when provided,
continues to override the shared retention setting for uploads.

Budget changes affect the next reservation immediately. Reducing the allowance
below retained usage preserves data and blocks new allocations until usage falls.
Retention changes apply to new uploads and new Blender jobs. Each job snapshots
retention at admission; its workspace persists that duration and publication
starts a new artifact lifetime of that duration. Existing timestamps are never
rewritten. Active upload leases, workers and downloads delay deletion and remain
charged even after expiry. Existing readers may finish; expired items reject new
downloads. Cleanup runs every minute and before new allocations; expiry therefore
does not promise immediate disk reclamation.

Before the first new reservation, the coordinator opens and verifies both
configured private stores under their existing exclusive root locks, including a
configured artifact root when Blender execution is disabled. It reconstructs
charges from each store's verified metadata. Existing state can exceed a reduced
shared limit without being deleted. An unavailable, corrupt or unreconciled root
blocks new shared reservations. Root locks and active-worker markers retain their
existing manual crash-recovery requirements.

The ledger updates synchronously before filesystem writes, so separate store
queues cannot race for the same bytes. Uploads reserve their full declared size;
the same upload pinned by several jobs remains charged once. Each workspace
reserves its control inputs plus maximum output. Publication releases only the
unused output allowance after the immutable publication receipt is committed.
Deletion releases capacity after filesystem removal succeeds; failed tombstone
deletions remain charged and are retried by cleanup. Failed reservation cleanup
also retains its charge until verified recovery.

Finished job metadata does not consume the 32 active-job slots. Up to 4096
unexpired terminal/active records are retained; further new requests fail with
`blender_queue_full`, and idempotent retries and existing results remain available.
The legacy small-script endpoint retains frames in RAM under its separate 64 MiB
ceiling and reserves maximum frame bytes before admission. It rejects new work
when full instead of evicting unexpired results. Disk artifacts and job records
remain process-local capabilities: retaining files does not provide restart-safe
HTTP job lookup.
