---
title: Jest memory-leak tests measure garbage, not leaks
section: Testing
---

# TPP: Jest memory-leak tests measure garbage, not leaks

`forceGC()` in `src/windows-memory-check.test.ts` calls `global.gc()`, but Jest
runs without `--expose-gc`, so nothing is collected. The "Per iteration" figure
is the garbage one call leaves behind, and the 100 KB-per-iteration limit tracks
how much work a call does, not whether memory is retained.

Measured on swift (Windows 11, 2026-12-02) for "should not leak memory on
repeated getVolumeMountPoints calls", run alone: 57.1–58.0 KB per iteration at
0ffefdf; 75.5–77.4 KB once the folder-mount fix added one more mount point on
that host; 107 KB, failing the limit, while two other processes built and tested
in the checkout. `npm run check:memory` runs with `--expose-gc` and measured
0.06 MB total growth for the same calls.

Done means no Jest test asserts on heap growth measured without collecting
garbage. `src/thread_safety.test.ts` and `src/windows-resource-security.test.ts`
call `global.gc` behind the same guard.
