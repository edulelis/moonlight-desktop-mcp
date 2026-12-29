# Security and data handling

## Trust model

Use this MCP only for hosts and desktop actions the user is authorized to
control. A screenshot can contain private messages, files, credentials, and
other sensitive desktop data. Pairing gives the local MCP client the Apollo
permissions granted to that identity; it is not a sandbox for actions on the
remote desktop.

## Local secrets and files

- `profiles.json` contains the dedicated client certificate and private key.
  It is written in the local MCP state directory with owner-only permissions
  where the platform supports POSIX modes.
- A profile can also contain a Wake-on-LAN MAC address and UDP broadcast
  destination. This is controller-side network configuration, not a remote
  credential; keep it with the same local profile data rather than sharing it
  in logs or chat unnecessarily.
- On Windows, protection is supplied by the selected user-profile directory’s
  ACL. Keep `MOONLIGHT_MCP_DATA_DIR` private to the user running the MCP.
- Per-session input keys are generated in memory, passed to the bridge via
  stdin, zeroed after launch, and never returned by a tool.
- Decoded frames are stored in local temporary session files. The MCP
  removes the session scratch directory after the native transport exits
  and reports `scratchCleanup: "failed"` if it cannot remove the files.
  OCR models remain in the local cache. Both stay on the controller.

Do not paste profile files, client keys, screenshots containing sensitive data,
or Apollo browser credentials into chat or issue trackers.

## Operational protections

- `session_preflight` reports missing permissions rather than elevating them.
- New launches require authenticated confirmation that the GameStream host
  is idle.
- The agent guide requires visible confirmation for consequential actions and
  visual verification for normal actions.
- `session_stop` disconnects only the owning MCP process's native transport
  and checks whether the host released the app. The host-wide GameStream
  `/cancel` can affect other clients.

## Recommended practice

Use a dedicated Apollo identity for this MCP, review its permissions in Apollo,
and remove that identity in Apollo if the invoker is lost or no longer trusted.
Keep the MCP data directory backed up only through an encrypted, access-limited
backup process. Re-pair after a suspected key disclosure.

## Dependency advisory disposition

The locked 0.10.1 dependency audit on 2026-12-29 reported zero advisories.
This release updates the runtime dependency resolutions and retains support for
Node 20. The dated 0.10.0 findings are recorded in the [changelog](../CHANGELOG.md).

Before publishing, rerun the audit against the exact lockfile and review the
availability of patched versions. The release workflow rejects critical
advisories. Keep dependency changes reviewable and run the relevant contract
and native checks before releasing.

## Capture resource bounds

The candidate limits PNG encoding to two active and two pending jobs. Cancelled
queued jobs are removed, and excess work is refused instead of allowing an
unbounded encoding backlog. A cancelled active job keeps its slot until its
underlying encoding finishes. RGB snapshot retention is limited to twelve
snapshots and 96 MiB, plus an encoded-image cache. These are component limits,
not a total-process memory cap: decoders, in-flight frames, OCR workers, and
image responses also require memory.
