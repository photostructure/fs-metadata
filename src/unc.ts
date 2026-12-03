// src/unc.ts

import type { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isAncestorOrSelf } from "./path";
import { isBlank, isString } from "./string";
import { RemoteInfo } from "./types/remote_info";

/**
 * Windows: the mount point of `resolved` when realpath() returned it in UNC
 * form, or undefined when it did not.
 *
 * Node's realpath() reports a path on a mapped drive in UNC form too (Z:\a →
 * \\nas\photos\a), so a mapped drive and a bare UNC path both arrive here.
 * Device matching cannot answer for either: the share's volume serial number
 * matches no local volume, or, for \\localhost\c$, matches C:\, which is not an
 * ancestor of the path.
 *
 * The answer is the input's drive letter when that drive maps to a share
 * containing `resolved`, so a path on Z: resolves to the "Z:\" that
 * getVolumeMountPoints() lists. Anything else, including a symlink that leaves
 * the mapped share, resolves to the `\\server\share\` root. realpath() of the
 * drive root touches only the drive that resolving `pathname` already went
 * through.
 *
 * @param pathname the caller's path, before realpath()
 * @param resolved realpath(pathname)
 */
export async function uncMountPoint(
  pathname: string,
  resolved: string,
  resolvePath: typeof realpath,
): Promise<string | undefined> {
  const share = parseUNCPath(resolved);
  if (share == null) return;
  const target = resolve(resolved);

  const drive = /^[a-z]:/i.exec(resolve(pathname))?.[0];
  if (drive != null) {
    const driveRoot = drive.toUpperCase() + "\\";
    // resolve() turns "\\nas\photos" into the root "\\nas\photos\", so
    // \\nas\photos2 does not count as inside it.
    const mapped = resolve(await resolvePath(driveRoot));
    if (isAncestorOrSelf(mapped, target)) {
      return driveRoot;
    }
  }
  return `\\\\${share.remoteHost}\\${share.remoteShare}\\`;
}

/**
 * Checks if a string is formatted as a valid UNC path.
 * A valid UNC path starts with double backslashes or slashes,
 * followed by a server/host name, and then a share name.
 * The path must use consistent slashes (all forward or all backward).
 *
 * @param path - The string to check
 * @returns boolean - True if the string is a valid UNC path, false otherwise
 */
export function parseUNCPath(
  path: string | null | undefined,
): RemoteInfo | undefined {
  if (path == null || isBlank(path) || !isString(path)) {
    return;
  }

  // Check for two forward slashes or two backslashes at start
  if (!path.startsWith("\\\\") && !path.startsWith("//")) {
    return;
  }

  // Determine slash type from the start of the path
  const isForwardSlash = path.startsWith("//");
  const slashChar = isForwardSlash ? "/" : "\\";

  // Split path using the correct slash type
  const parts = path.slice(2).split(slashChar);

  // Check minimum required parts (server and share)
  if (parts.length < 2) {
    return;
  }

  // Validate server and share names exist and aren't empty
  const [remoteHost, remoteShare] = parts;
  if (
    remoteHost == null ||
    isBlank(remoteHost) ||
    remoteShare == null ||
    isBlank(remoteShare)
  ) {
    return;
  }

  // Check for invalid characters in server and share names
  const invalidChars = /[<>:"|?*]/;
  if (invalidChars.test(remoteHost) || invalidChars.test(remoteShare)) {
    return;
  }

  // Check for mixed slash usage
  const wrongSlash = isForwardSlash ? "\\" : "/";
  if (path.includes(wrongSlash)) {
    return;
  }

  return { remoteHost, remoteShare, remote: true };
}
