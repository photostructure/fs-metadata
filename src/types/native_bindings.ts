// src/types/native_bindings.ts

import type { MountPoint } from "./mount_point";
import type { Options } from "./options";
import type { VolumeMetadata } from "./volume_metadata";

export interface NativeBindings {
  /**
   * Enable or disable debug logging. Set automatically if the `NODE_DEBUG`
   * environment matches `fs-meta`, `fs-metadata`, or
   * `photostructure:fs-metadata`.
   */
  setDebugLogging(enabled: boolean): void;

  /**
   * Sets a prefix for debug log messages. Defaults to the shortest enabled
   * debug log context, plus the process ID.
   */
  setDebugPrefix(prefix: string): void;

  /**
   * This is only available on macOS and Windows--Linux only hides files via
   * filename (if basename starts with a dot).
   */
  isHidden(path: string): Promise<boolean>;

  /**
   * This is only available on macOS and Windows--Linux only hides files via
   * filename (if basename starts with a dot).
   *
   * @param path The path to the file or directory to hide or unhide
   * @param hidden If true, the file or directory will be hidden; if false, it
   * will be unhidden
   * @throws {Error} If the operation fails
   */
  setHidden(path: string, hidden: boolean): Promise<void>;

  /**
   * Windows only. Creates a new, empty file whose owner is the process
   * token's user and whose protected DACL grants only that user Full Control.
   * `path` is fully qualified and `parent` is its directory. Resolves with
   * whether the ACL read back matched. See `createOwnerOnlyFile()` in
   * index.ts.
   */
  createOwnerOnlyFile(path: string, parent: string): Promise<boolean>;

  /**
   * Windows only. Creates a new directory with the owner-only ACL, inherited
   * by entries created inside it. Arguments and result as for
   * `createOwnerOnlyFile`.
   */
  createOwnerOnlyDirectory(path: string, parent: string): Promise<boolean>;

  /**
   * Windows only. Replaces the owner and DACL of an existing file or
   * directory (fully qualified `path`) with the owner-only ACL. Resolves with
   * whether the ACL read back matched. See `setOwnerOnly()` in index.ts.
   */
  setOwnerOnly(path: string): Promise<boolean>;

  /**
   * This is only available on macOS and Windows--Linux directly reads from the
   * proc mounts table.
   */
  getVolumeMountPoints(
    options?: Pick<Options, "timeoutMs"> & {
      /**
       * Skip per-volume health/accessibility probing. Windows honors this by
       * reading only the logical drive strings and the mount manager's folder
       * mount points, and omitting `GetDriveTypeW`,
       * the drive status check, and `GetVolumeInformationW`, so a disconnected
       * network drive cannot stall enumeration. The returned entries carry
       * only `mountPoint`. macOS still classifies the `MNT_NOWAIT` mount table
       * but skips every per-path `faccessat` accessibility probe. Used by
       * internal path resolution and volume mount subscriptions.
       */
      skipHealthProbes?: boolean;
    },
  ): Promise<MountPoint[]>;

  /**
   * This is only a partial implementation for most platforms, to minimize
   * native code when possible. The javascript side handles a bunch of
   * subsequent parsing and extraction logic.
   */
  getVolumeMetadata(options: GetVolumeMetadataOptions): Promise<VolumeMetadata>;

  /**
   * macOS only: lightweight mount point lookup using fstatfs().
   * Returns the f_mntonname for the given directory path without fetching
   * full volume metadata (no DiskArbitration, no IOKit, no space calculation).
   */
  getMountPoint?(
    path: string,
    options?: Pick<Options, "timeoutMs">,
  ): Promise<string>;
}

export type GetVolumeMetadataOptions = {
  mountPoint: string;
  device?: string;
  /**
   * Filesystem type (from the mount table on Linux). Used by the native Linux
   * worker to gate btrfs-only probes (e.g. the subvolume-UUID ioctl) so they
   * are not attempted on other filesystems.
   */
  fstype?: string;
} & Partial<Pick<Options, "timeoutMs" | "skipNetworkVolumes">>;

export type NativeBindingsFn = () => NativeBindings | Promise<NativeBindings>;
