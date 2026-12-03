---
title: macOS devicefs mount is healthy in getVolumeMountPoints() but partial in getAllVolumeMetadata()
section: Volume metadata
---

# TPP: devicefs status mismatch on macOS

On m1 (macOS 27.2.1), `src/volume_metadata.test.ts` › "getAllVolumeMetadata()
should get metadata for all volumes" failed in both the CJS and ESM runs, also
on a clean checkout of `main` 7639373, because Xcode's CoreDevice FSKit mount
(`devices -- file:///…/CoreDeviceService/Data/` on
`~/Library/Developer/CoreDevice/DeviceFS`, fstype `devicefs`) reported
`status: "healthy"` from `getVolumeMountPoints()` and `status: "partial"`
from `getAllVolumeMetadata()`.

Status: COMPLETE.

## Outcome

- Cause: `GetDiskArbitrationInfoSafe()` (`src/darwin/volume_metadata.cpp`)
  passed every non-network `mountFrom` to `DADiskCreateFromBSDName()`.
  DiskArbitration knows only disk devices, so every volume mounted from
  something else failed there and was marked `partial`: `devfs` at `/dev`,
  autofs maps (`map auto_home`), and FSKit mounts such as `devicefs`. The
  behavior dates from `bfbeafb` (2024-12) and shipped in every release
  through 2.6.2; CI's macOS runners have no such non-system mount, so only the
  test on m1 caught it.
- Fix: skip DiskArbitration when `mountFrom` does not start with `/dev/`, and
  report `healthy`, as network filesystems already do. `ClassifyMacVolume()`
  adds nothing for such a source: without a DA disk it reduces to the
  `MNT_SNAPSHOT` check `ClassifyMacVolumeByFlags()` already applied.
- Rejected: relaxing the test to accept `partial`, which would leave the two
  APIs disagreeing about the same volume.
- Test: `src/volume_metadata.test.ts` › "reports a mount without a disk device
  as healthy, as getVolumeMountPoints() does" (`/dev`, present on every Mac).
