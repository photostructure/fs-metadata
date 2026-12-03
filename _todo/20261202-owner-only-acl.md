# TPP: Native owner-only ACL API (Windows)

## Summary

PhotoStructure's `src/core/settings/AuthPersistenceWindows.ts` restricts
`auth.db`, the cookie secret, the library's `auth/` folder, and settings files
that hold sign-in secrets by running a Windows PowerShell 5.1 script per path.
That fails on every protected write where AppLocker or App Control puts
PowerShell in ConstrainedLanguage mode, and a file created and then restricted
can be opened by another local user in the gap (the open handle keeps reading
later writes). This plan adds native, async APIs that create a file or
directory owner-only from the moment it exists, and restrict an existing one,
with errors that separate "this volume keeps no ACLs" from every other
failure.

## Current phase

- [x] Research & Planning
- [x] Public API approved by Matthew: three functions, Node-style errors
      (`ENOTSUP` for no ACLs), `ENOSYS` on macOS/Linux (accepted as
      recommended, 2026-12-02)
- [x] Write breaking tests (`src/owner_only.test.ts`)
- [x] Implementation (`src/windows/owner_only.cpp`, `src/owner_only.ts`)
- [x] cpp:resource-review on the native code
- [x] `npm run preflight` (swift has no `make`), CHANGELOG entry
- [x] Simplified after Matthew's gavel review ("far too much code"; work
      must stay off the event loop): SDDL-built descriptor, one generic
      worker, path checks and resolution in TypeScript
- [x] Structural read-back instead of SDDL string edits (20-9, accepted as
      recommended); "(Windows error N)" restored in messages
- [x] Moved onto `main` 318cab0 (volume-resolution fix); CHANGELOG `### Added`
      sits above their `### Changed` under `## [Unreleased (minor)]`
- [x] Paths must be fully qualified, and a last component of only spaces or
      dots is rejected (20-12, 20-13, from Matthew's gavel comment)
- [x] coding:second-opinion LAND from Codex and Claude on this tree
- [x] Gavel approval of both tabs on swift (`owner-only-api`,
      `owner-only-native`), then commit on `feat/owner-only-acl`
- [ ] Elevated run of `src/owner_only.test.ts` on swift (needs Matthew to
      accept a UAC prompt; GitHub's Windows runners run elevated, so CI also
      covers it)

Worktree: `C:\Users\matth\src\fs-metadata-acl`, branch `feat/owner-only-acl`,
based on `main` 318cab0.

## Decisions

- `ERR_OWNER_ONLY_VERIFY` has no `errno`: it is not a system error, and
  Node.js's own `ERR_*` errors carry none. Every system error carries one.
- Paths must be fully qualified (20-12, accepted as recommended):
  `qualifiedPath()` throws a `TypeError` for `x`, `C:x`, `\x`, or `/x`, which
  depend on the working directory or its drive. A service starts in
  `C:\Windows\System32`, and a security API should not guess where a
  relative name lands. Rejected: resolving relative paths at call time, as
  `fs` does. This replaced 20-11's blank-path check: `setOwnerOnly("  ")`
  made the working directory owner-only (measured on swift), and a blank
  path is not fully qualified. A UNC path needs a server and a share:
  `path.resolve()` turns `\\server` into `C:\server`.
- A last component made only of spaces or dots is a `TypeError` (20-13,
  accepted as recommended): Win32 strips them, so passing `join(dir, " ")`
  to `setOwnerOnly()` made `dir` owner-only (measured on swift). Rejected:
  keeping `fs` behavior. Trailing spaces after other characters still follow `fs`
  (`"a "` names `a`).
- `createOwnerOnlyFile` opens with `FILE_FLAG_OPEN_REPARSE_POINT`, so
  `CREATE_NEW` refuses a dangling file symlink instead of creating its target.
- The descriptor is built from one SDDL string. `Matches()` checks the
  read-back structurally: `EqualSid` on the owner, `SE_DACL_PROTECTED` set
  (other control bits, such as the auto-inherited flag `SetNamedSecurityInfoW`
  adds, are ignored), one ACE, byte-identical to the ACE parsed from the same
  SDDL (20-9, accepted as recommended; rejected: comparing SDDL text, which
  needed string edits and relied on identical spelling, and per-field ACE
  checks, which state "owner-only" a second time).
- Error messages end with "(Windows error N)" for Win32 failures, because
  libuv maps unfamiliar codes to `UNKNOWN`.

## Found during implementation

- Setting the owner needs `WRITE_OWNER`, which owners do not hold implicitly
  (they hold `READ_CONTROL` and `WRITE_DAC`). Under `C:\tmp`, whose inherited
  ACL grants Authenticated Users Modify, `SetNamedSecurityInfoW` with
  `OWNER_SECURITY_INFORMATION` fails with error 5 even when the owner would
  not change. PhotoStructure's PowerShell script fails the same way there.
  `setOwnerOnly()` therefore sets the owner only when another principal owns
  the entry.
- `CreateFileW` with `CREATE_NEW` on an existing directory or junction fails
  with error 5 (`EPERM`), not 80 (`EEXIST`). Documented, not translated.
- Errors from the addon fail `instanceof Error` inside Jest's VM context;
  tests use `util.types.isNativeError`, as `darwin-native-errors.test.ts`
  does.
- `uv.h` must be included before `<windows.h>` (winsock2 ordering).
- The `no ACL` tests run only with `FS_METADATA_TEST_NO_ACL_DIR` set to a
  directory on FAT32/exFAT. On swift:
  `C:\fs-metadata-test\exfat\zz-acl-test` (create it first, delete it after:
  the volume-resolution tests read the first three children of that mount).

## Required reading

- `src/windows/hidden.cpp`: the existing Windows write API (`SafeAsyncWorker`,
  deferred promise, `FSException`).
- `src/windows/security_utils.h`: `IsPathSecure` rejects `\\?\` and `\\.\`
  prefixes and `..`, so it cannot validate paths for this API as is.
- `src/darwin/native_job.cpp` `NativeSystemError()`: the only native error
  today that carries `code`/`errno`/`syscall`/`path`. Windows `FSException`
  errors carry only a message.
- PhotoStructure `src/core/settings/AuthPersistenceWindows.ts` and its callers
  `AuthSettingsPersistence.ts`, `SettingsIO.ts`,
  `src/library/auth/AuthPersistence.ts`.

## What the PowerShell script does (must match)

- Refuses a missing path or a reparse point.
- Owner = the token user SID (`TokenUser`), also when elevated.
- Protected DACL, exactly one Allow ACE: that SID, Full Control
  (`FILE_ALL_ACCESS`, 0x1F01FF). Directories `OBJECT_INHERIT_ACE |
CONTAINER_INHERIT_ACE`; files no inheritance flags.
- Reads the ACL back and fails unless it is exactly that.

## Lore (measured on swift, Windows 11 26300, non-elevated user `mrm`)

Probe: `AclProbe.cs` (C# P/Invoke over the same Win32 calls) in the session
scratchpad. Results:

- NTFS `C:`, `CreateFileW` `CREATE_NEW` with the descriptor: ok, read back
  `O:<sid>D:P(A;;FA;;;<sid>)`.
- NTFS `C:`, `CreateDirectoryW` with the descriptor: ok,
  `O:<sid>D:P(A;OICI;FA;;;<sid>)`.
- NTFS, existing entry, `CreateFileW` `CREATE_NEW` / `CreateDirectoryW`: 80
  `ERROR_FILE_EXISTS` / 183 `ERROR_ALREADY_EXISTS`.
- NTFS, existing entry, `SetNamedSecurityInfoW` OWNER + DACL + PROTECTED_DACL:
  ok, read back `D:PAI(...)`. The SE_DACL_AUTO_INHERITED bit is set, so
  verification must ignore it.
- Missing file, `SetNamedSecurityInfoW`: 2 `ERROR_FILE_NOT_FOUND`.
- Missing parent, `CreateFileW`: 3 `ERROR_PATH_NOT_FOUND`.
- Junction, `GetFileAttributesW`: `FILE_ATTRIBUTE_REPARSE_POINT` set.
- `\\?\C:\...` of 363 characters, all three operations: ok.
- `\\localhost\c$\...`, all three: ok; `GetVolumeInformationW` reports NTFS
  with `FILE_PERSISTENT_ACLS`.
- `\\?\UNC\localhost\c$\...`, create a file and restrict a directory: ok.
- exFAT (folder mount `C:\fs-metadata-test\exfat`), all three: **all return
  success**; read back `O:WD D:NO_ACCESS_CONTROL` (owner Everyone, NULL DACL).
  `GetVolumeInformationW` flags 0x20206, no `FILE_PERSISTENT_ACLS` (0x8).
- Directory with an existing child, `SetNamedSecurityInfoW` on the directory:
  the child's 14 inherited ACEs are replaced by one inherited owner ACE.

Consequences:

- No Win32 error marks "no ACLs" on exFAT. Detect it from
  `FILE_PERSISTENT_ACLS` via `GetVolumeInformationByHandleW` on the parent
  directory (create) or the target (restrict), before changing anything. A
  new entry always lives on its parent directory's volume, folder mounts
  included.
- Use `SetNamedSecurityInfoW` for restrict, not handle-based
  `SetSecurityInfo`: only the named call propagates to existing children,
  which is what `.NET SetAccessControl` gave the `auth/` folder.
- Restrict must refuse reparse points. Open the target with
  `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`, check the
  attribute by handle, and hold the handle without `FILE_SHARE_DELETE` across
  the named set and the read-back so the name cannot be swapped for a link.
- `IsPathSecure` rejects `\\?\`, so this API does not use it. The TypeScript
  layer's `qualifiedPath()` rejects a path that is not fully qualified, one
  whose last component is only spaces or dots, and one containing NUL (which
  would truncate it). It normalizes the rest with `path.resolve()`, which also
  normalizes `..` and `/` inside a `\\?\` path, and the native layer uses that
  one result for the volume check and the create or set. An alternate data
  stream name (`file:s`) is not rejected: the new stream keeps its file's
  ACL, so the read-back fails with `ERR_OWNER_ONLY_VERIFY`.
- `CreateFileW` follows a dangling file symlink with `CREATE_NEW` and creates
  its target unless `FILE_FLAG_OPEN_REPARSE_POINT` is set.

Not reproduced (no hardware or elevation tonight):

- Elevated process. Expectation from the API contract: an explicit owner SID
  in the descriptor wins over the token's default owner (Administrators).
  Test it with an elevated `npm test` run on swift; that needs Matthew to
  accept a UAC prompt.
- FAT32 (only exFAT was available). Expected to match exFAT.
- An SMB share whose filesystem keeps no ACLs. `\\localhost\c$` reports NTFS.

## Tasks (after API approval)

1. Tests first (`src/owner_only.test.ts`, Windows-gated): create file/dir and
   read back SDDL via a test helper; EEXIST, ENOENT, reparse refusal, `\\?\`
   and `\\localhost\c$` paths, exFAT → ENOTSUP when
   `C:\fs-metadata-test\exfat` is mounted (skip otherwise), directory restrict
   propagates to a child. Non-Windows: rejects with the agreed code.
2. Native `src/windows/owner_only.{h,cpp}`: token SID via
   `GetTokenInformation(TokenUser)`, descriptor built from an SDDL string,
   `CreateFileW`/`CreateDirectoryW` with `SECURITY_ATTRIBUTES`,
   `SetNamedSecurityInfoW`, read-back verify via `GetSecurityInfo` on the
   held handle, checked structurally (`Matches()`). RAII for token, handles,
   `LocalFree`d descriptors. Errors carry `code`/`errno`/`syscall`/`path`.
3. Register in `src/binding.cpp`, add the `.cpp` to `binding.gyp` win
   sources, types in `src/types/native_bindings.ts`, wrappers and exports in
   `src/index.ts`.
4. `cpp:resource-review`, `make preflight`, CHANGELOG entry, second opinion,
   commit on `feat/owner-only-acl`. No push, merge, or release.
