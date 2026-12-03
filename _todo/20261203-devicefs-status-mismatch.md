---
title: macOS devicefs mount is healthy in getVolumeMountPoints() but partial in getAllVolumeMetadata()
section: Testing
---

# TPP: devicefs status mismatch on macOS

On m1 (macOS 27.2.1), `src/volume_metadata.test.ts` › "getAllVolumeMetadata()
should get metadata for all volumes" fails in both the CJS and ESM runs, and
also on a clean checkout of `main` 7639373. The failing volume is the
CoreDevice FSKit mount:

    devices -- file:///Users/mrm/Library/Containers/com.apple.CoreDevice.CoreDeviceService/Data/
      on /Users/mrm/Library/Developer/CoreDevice/DeviceFS
      (devicefs, local, nodev, nosuid, noowners, noatime, quarantine, nobrowse, fskit, mounted by mrm)

`getVolumeMountPoints()` reports it `status: "healthy"`, and
`getAllVolumeMetadata()` reports `status: "partial"` with `uuid: null` and
`label: null`. The test expects every healthy mount point's fields, status
included, in its metadata.

Not yet decided: whether `partial` is correct for a volume without IOMedia
(so the test should allow it, as it already skips unhealthy mount points), or
whether the metadata path should report `healthy` like the mount-point path.
Read `doc/system-volume-detection.md` and `src/darwin/volume_metadata.cpp`
first.
