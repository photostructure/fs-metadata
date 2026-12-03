# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Project Overview

@photostructure/fs-metadata - Cross-platform native Node.js module for filesystem metadata retrieval.

### Directory Structure

- `src/` - Source code (TypeScript and C++)
- `dist/` - Compiled JavaScript output (gitignored)
- `doc/` - Static documentation (manually written, checked into git)
- `build/` - All build artifacts (gitignored)
  - `build/docs/` - Generated API documentation from TypeDoc (deployed to GitHub Pages)
- `scripts/` - Build and utility scripts
- `prebuilds/` - Prebuilt native binaries for different platforms

### Script Preferences

**Always** use TypeScript (`.ts`) scripts executed with `tsx` instead of:

- `.js` scripts (require compilation or older Node.js syntax)
- `.mjs` scripts (ESM-only, compatibility issues)
- `.cjs` scripts (CommonJS-only, less type safety)

TypeScript with tsx provides type safety, modern syntax, and seamless execution.

## Critical Knowledge

### Testing File System Metadata

**Never** expect exact equality for dynamic values (`available`, `used`) between calls. Only verify:

- Value exists and has correct type: `typeof result.available === 'number'`
- Test static properties (`size`, `mountFrom`, `fstype`) for exact equality
- Avoid range assertions (`available > 0`) - file changes can be dramatic

### Cross-Module Compatibility

Use `_dirname()` from `./dirname` instead of `__dirname` - works in both CommonJS and ESM contexts.

### Node.js Version Compatibility

Jest 30 doesn't support Node.js 23. Use Node.js 20, 22, or 24.

## System Volume Detection

**IMPORTANT: Read `doc/system-volume-detection.md` before modifying any system volume detection logic.** It documents the full detection strategy across all platforms, including flag matrices and rationale for each approach.

Summary:

- The root `/` is a sealed, read-only APFS snapshot whose **UUID changes on every OS update** — never use it for persistent identification.
- **Primary detection** combines mount flags with APFS volume roles: `MNT_SNAPSHOT || (MNT_DONTBROWSE && hasApfsRole && role != "Data")`. See `ClassifyMacVolume()` in `src/darwin/system_volume.h`.
- The APFS role string is exposed as `volumeRole` on `MountPoint` and `VolumeMetadata`.
- **Fallback** uses `MNT_SNAPSHOT` only from `statfs` `f_flags` if DA session creation fails.
- `MNT_DONTBROWSE` is safe to use **only when combined with a non-Data APFS role**. The Data volume (`/System/Volumes/Data`) has `MNT_DONTBROWSE` but role `"Data"`, so it is correctly excluded.
- Pseudo-filesystems like `devfs` (no IOMedia, no APFS role) are caught by TypeScript fstype/path heuristics.

## Windows-Specific Issues

### Windows CI Jest Worker Failures

**Problem**: Jest worker processes fail on Windows CI environments (both x64 and ARM64) with "Jest worker encountered 4 child process exceptions".

**Solution for Memory Tests**:

Memory tests now use a standalone TypeScript runner (`src/test-utils/memory-test-runner.ts`) that bypasses Jest entirely on all platforms. This provides more accurate memory measurements without Jest overhead and avoids worker process issues.

- Run full memory check suite (includes native tools): `npm run check:memory`
- Memory test logic is in `src/test-utils/memory-test-core.ts`

**Workaround for Other Tests**:

1. Jest is configured to use single worker mode (`maxWorkers: 1`) for all Windows CI environments
2. Tests that stress worker threads or concurrency are skipped on Windows CI using `describeSkipWindowsCI` or `describePlatformStable`:

- `worker_threads.test.ts` - Worker thread integration tests
- `thread_safety.test.ts` - Concurrent operations stress tests
- `windows-memory-check.test.ts` - Memory leak detection (Windows only)
- `windows-resource-security.test.ts` - Resource handle leak tests (Windows only)

**Note**: These tests pass locally but fail in CI. The native module loads correctly, but Jest's worker process management has fundamental incompatibilities with these specific tests on GitHub Actions Windows runners.

**Test files that run alone (all platforms)**:

`isolatedTests` in `jest.config.cjs` lists test files that change or measure machine-wide state,
such as `subst` drive letters or heap growth, so they fail when other test files run at the same
time. Without `TEST_ISOLATED=1`, Jest skips them (`testPathIgnorePatterns`); with it, Jest runs
only them, with one worker and coverage off. `npm run test:cjs` and `npm run test:esm` each run
both halves. `npm test -- <file>` finds every file, listed or not. Add a file to the list, with a
comment saying what it changes or measures, when it fails only under parallel load.

### Build Architecture Issue

**Problem**: "No Target Architecture" error from Windows SDK headers when building with node-gyp/prebuildify.

**Solution**: Use `scripts/prebuildify-wrapper.ts` which sets the `CL` environment variable with architecture defines:

- For x64: `CL=/D_M_X64 /D_WIN64 /D_AMD64_`
- For ARM64: `CL=/D_M_ARM64 /D_WIN64`

**Why This is Necessary**:

- Prebuildify doesn't properly pass architecture defines from binding.gyp conditions
- The Windows SDK requires these macros before including `<windows.h>`
- Projects like node-sqlite avoid this by not using Windows headers directly

**Why Other Approaches Failed**:

- **Source file defines**: Would hardcode x64 defines, breaking ARM64 builds
- **windows_compat.h wrapper**: Can't distinguish x64 from ARM64 at compile time
- **binding.gyp conditions**: Not evaluated properly by prebuildify
- **msvs_settings defines**: Not passed through to the compiler

### Memory Testing Limitations

Traditional Windows tools **do not work** with Node.js native modules:

- **Dr. Memory**: Fails with "Unable to load client library: ucrtbase.dll"
- **Debug CRT builds**: Cannot be loaded by Node.js (missing debug runtime + UNC path issues)
- **Visual Leak Detector**: Requires debug builds which don't work
- **Application Verifier**: Cannot hook into Node.js memory management

Use JavaScript-based memory testing (`src/windows-memory-check.test.ts`) instead.

### Static Analysis (clang-tidy) on Windows

**Windows clang-tidy diagnostics are authoritative and are not filtered.** The generated
compilation database includes the MSVC standard library and Windows SDK using argument arrays,
so paths containing spaces remain intact and this project's `src/windows/string.h` cannot shadow
the CRT's `<string.h>`.

- Treat diagnostics in first-party code as actionable.
- Missing MSVC or SDK include directories fail compilation-database generation instead of
  producing misleading cascades of standard-library errors.
- See `doc/windows-clang-tidy.md` and `doc/native-hardening.md` before changing the setup.

### WSL Development

Run Windows commands from WSL:

```bash
cmd.exe /c "cd C:\\Users\\matth\\src\\fs-metadata && npm test"
# Or create helper: echo 'cmd.exe /c "cd C:\\Users\\matth\\src\\fs-metadata && $@"' > ~/bin/win-run
```

## Memory Leak Detection

Run `npm run check:memory` for comprehensive platform-specific testing:

- **All platforms**: JavaScript memory tests with GC triggers
- **Windows**: Handle count monitoring via `process.report`
- **Linux**: Valgrind + AddressSanitizer/LeakSanitizer
- **macOS**: AddressSanitizer + UBSan; runtime-load/SIP interceptor failures fail the check

## CI/CD Test Reliability

### Critical Anti-Patterns

**Never** use these to "fix" async issues:

```javascript
// BAD: Arbitrary timeouts
await new Promise((resolve) => setTimeout(resolve, 100));
// BAD: Forcing GC
if (global.gc) global.gc();
// BAD: setImmediate in afterAll
afterAll(async () => {
  await new Promise((resolve) => setImmediate(resolve));
});
```

### Windows Directory Cleanup

Always use retry logic:

```typescript
await fsp.rm(tempDir, {
  recursive: true,
  force: true,
  maxRetries: process.platform === "win32" ? 3 : 1,
  retryDelay: process.platform === "win32" ? 100 : 0,
});
```

### Platform Performance Multipliers

- Alpine Linux (musl): 2x slower
- ARM64 emulation: 5x slower
- Windows processes: 4x slower
- macOS VMs: 4x slower

### Multi-Process Synchronization

Use explicit signals:

```javascript
console.log("READY"); // Signal readiness
console.log("RESULT:" + outcome); // Signal result
```

## Release Process

Releases use npm Trusted Publishing and staged approval. GitHub Actions must
have access to these organization-level signing secrets:

- `SSH_SIGNING_KEY`: SSH private signing key
- `GIT_USER_NAME`: release commit author name
- `GIT_USER_EMAIL`: release commit author email

Do not create or move a release tag manually. Do not run `npm publish` from a
workstation. To release:

1. Write the release notes in `CHANGELOG.md` under a heading that names the
   version bump: `## [Unreleased (patch)]`, `## [Unreleased (minor)]`, or
   `## [Unreleased (major)]`.
2. Run the **Build & Prepare Release** workflow on `main`. It takes no input.
3. Wait for `publish.yaml` to validate, build, test, and stage the exact tag.
4. Inspect the staged package on npm and approve it with 2FA. The
   **Create immutable GitHub release** job in `publish.yaml` waits for that
   approval, then creates the GitHub release with the version's `CHANGELOG.md`
   section above GitHub's generated notes.

See `doc/RELEASING.md` for the complete procedure and failure recovery.

## General guidance

Never do inline imports like `const { mkdirSync } = await import("node:fs");` -- just use standard imports.

**NEVER** add "Generated with Codex" or "Co-Authored-By: Codex" lines to git commit messages. Keep commits clean and professional.
