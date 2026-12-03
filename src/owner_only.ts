// src/owner_only.ts

import { constants } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { isMacOS, isWindows } from "./platform";
import type { NativeBindingsFn } from "./types/native_bindings";

export function notImplemented(syscall: string, path: string): Error {
  return Object.assign(
    new Error(
      `ENOSYS: owner-only permissions are implemented only on Windows and macOS, ${syscall} '${path}'`,
    ),
    // libuv's errno is the negated platform errno on macOS and Linux.
    { code: "ENOSYS", errno: -constants.errno.ENOSYS, syscall, path },
  );
}

// A drive letter and separator, or two separators followed by a server and a
// share (\\server\share, \\?\C:, \\.\C:). resolve() puts a server alone
// (\\server) onto the current drive.
const FullyQualified = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/])/i;

/**
 * Returns `path` for the native layer, or throws a TypeError for a path these
 * functions must not guess at: one that depends on the working directory (or,
 * on Windows, its drive), one whose last component Win32 would strip away, or
 * one containing NUL. On Windows, `..`, `/`, and trailing separators are
 * normalized, as Win32 itself does. On macOS only trailing separators are
 * removed, because they make the kernel follow a final symlink; the kernel
 * resolves `..` after following a symlink, so collapsing it here could name a
 * different file than `node:fs` reaches with the same string.
 */
export function qualifiedPath(path: string): string {
  // A NUL would make the native call act on a shorter path than the caller
  // named.
  if (path.includes("\0")) {
    throw new TypeError("Path must not contain NUL characters");
  }
  if (!isWindows) {
    if (!path.startsWith("/")) {
      throw new TypeError(`Path must be absolute: ${JSON.stringify(path)}`);
    }
    return path.replace(/\/+$/, "") || "/";
  }
  if (!FullyQualified.test(path)) {
    throw new TypeError(
      `Path must be fully qualified (C:\\..., \\\\server\\share\\..., or \\\\?\\...): ${JSON.stringify(path)}`,
    );
  }
  const target = resolve(path);
  // Win32 strips trailing spaces and dots from the last component, so a
  // component made only of them would name its parent.
  if (/^[. ]+$/.test(basename(target))) {
    throw new TypeError(
      `Path must not end in a name made only of spaces or dots: ${JSON.stringify(path)}`,
    );
  }
  return target;
}

// The native calls resolve with whether the permissions read back matched.
function requireMatched(matched: boolean, path: string): void {
  if (!matched) {
    const [what, syscall] = isWindows
      ? ["ACL", "GetSecurityInfo"]
      : ["owner, mode, or ACL", "acl_get_fd_np"];
    // Not a system error, so no errno, like Node.js's own ERR_* errors.
    throw Object.assign(
      new Error(
        `ERR_OWNER_ONLY_VERIFY: the ${what} read back is not owner-only, ${syscall} '${path}'`,
      ),
      { code: "ERR_OWNER_ONLY_VERIFY", syscall, path },
    );
  }
}

const isSupported = isWindows || isMacOS;

export async function createOwnerOnlyFileImpl(
  path: string,
  nativeFn: NativeBindingsFn,
): Promise<void> {
  if (!isSupported) throw notImplemented("createOwnerOnlyFile", path);
  const target = qualifiedPath(path);
  const native = await nativeFn();
  requireMatched(
    await native.createOwnerOnlyFile(target, dirname(target)),
    target,
  );
}

export async function createOwnerOnlyDirectoryImpl(
  path: string,
  nativeFn: NativeBindingsFn,
): Promise<void> {
  if (!isSupported) throw notImplemented("createOwnerOnlyDirectory", path);
  const target = qualifiedPath(path);
  const native = await nativeFn();
  requireMatched(
    await native.createOwnerOnlyDirectory(target, dirname(target)),
    target,
  );
}

export async function setOwnerOnlyImpl(
  path: string,
  nativeFn: NativeBindingsFn,
): Promise<void> {
  if (!isSupported) throw notImplemented("setOwnerOnly", path);
  const target = qualifiedPath(path);
  requireMatched(await (await nativeFn()).setOwnerOnly(target), target);
}
