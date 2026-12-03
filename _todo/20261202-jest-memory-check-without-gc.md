# TPP: Jest memory-leak tests measure garbage, not leaks

## Summary

`src/windows-memory-check.test.ts` calls `global.gc()` through `forceGC()`,
but Jest runs without `--expose-gc`, so `global.gc` is undefined and nothing is
collected. Its "Per iteration" figure is therefore the garbage one call leaves
behind, and the 100 KB-per-iteration limit tracks how much work a call does,
not whether memory is retained.

Measured on swift (Windows 11, 2026-12-02), "should not leak memory on
repeated getVolumeMountPoints calls", run alone:

- HEAD 0ffefdf: 57.1, 58.0, 57.8 KB per iteration.
- With the folder-mount change, which enumerates one more mount point on that
  host and health-probes it: 75.5–77.4 KB over five runs.
- The same tree while two other processes built and tested in the checkout:
  107 KB, failing the 100 KB limit.

`npm run check:memory` (`scripts/check-memory.ts`, run with `--expose-gc`)
passed in the same preflight, with 0.06 MB total growth for
`getVolumeMountPoints`. That is the check that can see a leak.

## Current phase

- [ ] Research & Planning
- [ ] Write breaking tests
- [ ] Design alternatives
- [ ] Task breakdown
- [ ] Implementation
- [ ] Review & Refinement
- [ ] Final Integration
- [ ] Review

## Description

Make the Jest memory tests either collect garbage before measuring, or stop
asserting on heap growth and defer to `npm run check:memory`. Options to weigh:
obtain `gc` in-process (`v8.setFlagsFromString("--expose-gc")` then
`vm.runInNewContext("gc")`), add `--expose-gc` to the Jest node options, or
delete the duplicated assertions. Check `windows-memory-check.test.ts` and any
other test that calls `global.gc` for the same pattern.
