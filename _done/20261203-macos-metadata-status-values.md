---
title: macOS getVolumeMetadata() returns statuses outside VolumeHealthStatuses
section: Volume metadata
---

# TPP: macOS metadata status values

`src/darwin/volume_metadata.cpp` set `status` to `"partial"` when a
DiskArbitration call failed (no session, disk reference, description, or
volume path) on a volume that statfs had already read, to `"error"` when the
classification threw, and to `"ready"` between the two steps. None was in
`VolumeHealthStatuses` (`src/volume_health_status.ts`). `MountPoint.status` is
typed `VolumeHealthStatus | string`, so the compiler accepted them, but callers
testing for `healthy` saw an accessible volume as unhealthy.
`getVolumeMetadataImpl()` lets the native status win on purpose
(`compactValues({ status, ...metadata })`). Seen in a Codex review sandbox,
where `DASessionCreate` fails and a cryptex APFS volume makes
`src/volume_metadata.test.ts` › "should get metadata for all volumes" fail.

Status: COMPLETE.

## Outcome

- `partial` is a `VolumeHealthStatuses` value: accessible, but some metadata
  (`uuid`, `label`, `volumeRole`) could not be read. Decided by Matthew
  (1A-5 A, accepted as recommended).
- The native status starts as `healthy` once statfs has read the volume, and
  only DiskArbitration failures lower it to `partial`. A thrown
  classification now reports `partial`, not `error`. `"ready"` is gone; it
  survived only when the job was cancelled after taking the DiskArbitration
  lock, and a cancelled job rejects or is discarded, so no caller saw it.
- Tests: `src/darwin-native-exit.test.ts` › "reports a volume whose
  DiskArbitration lookup fails with a documented status" loads
  `src/test-utils/darwin-blocking-interposer.cpp` with `FSMETA_TEST_FAIL=da`
  so `DASessionCreate` returns NULL. `src/volume_metadata.test.ts` › "should
  get metadata for all volumes" now accepts `partial` metadata for a mount
  point whose probe reports `healthy`, which fixes the sandbox failure. Check
  it with the interposer loaded, running node directly, since macOS strips
  `DYLD_*` variables from scripts started through `/usr/bin/env`, such as
  `npx`:

  ```bash
  clang++ -std=c++20 -dynamiclib -framework DiskArbitration \
    -framework CoreFoundation src/test-utils/darwin-blocking-interposer.cpp \
    -o "$TMPDIR/fail-da.dylib"
  TEST_ESM=0 DYLD_INSERT_LIBRARIES="$TMPDIR/fail-da.dylib" FSMETA_TEST_FAIL=da \
    node node_modules/jest/bin/jest.js --no-coverage src/volume_metadata.test.ts
  ```
