// src/types/options.ts

import type { MountPoint } from "./mount_point";

/**
 * Configuration options for filesystem operations.
 *
 * @see {@link optionsWithDefaults} for creating an options object with default values
 * @see {@link OptionsDefault} for the default values
 */
export interface Options {
  /**
   * Pre-fetched mount points to use instead of querying the system.
   *
   * When provided, functions like {@link getMountPointForPath} and
   * {@link getVolumeMetadataForPath} will use these mount points for device ID
   * matching instead of calling {@link getVolumeMountPoints} internally. This
   * avoids redundant system queries when resolving multiple paths.
   *
   * Obtain via `getVolumeMountPoints({ includeSystemVolumes: true })` — system
   * volumes must be included for device ID matching to work correctly.
   * On Linux that public list intentionally omits detected file mount targets.
   * Remote targets are not classified when `skipNetworkVolumes` is true. Omit
   * this option when resolving a path that may itself be a file bind mount, or
   * include that exact target in a custom array.
   *
   * Windows paths that resolve to UNC form (including paths on mapped drives)
   * do not consult this array; see `getMountPointForPath()`.
   *
   * On Linux and Windows, resolution prefers entries that are path ancestors
   * of the target. If this array contains no ancestor of the target path, a
   * same-device entry that is *not* an ancestor may be returned instead. That
   * fallback is intentional (it lets bind-mounted paths resolve to their
   * canonical mount point), but it means an incomplete or hand-picked array
   * can match an entry with no path relationship to the target.
   *
   * A long array is cheap: only entries that are path ancestors of the target
   * are `stat()`ed, and the rest are touched solely when no ancestor is on the
   * target's device, at most {@link maxConcurrency} at a time. An unreachable
   * entry therefore costs nothing unless the target actually resolves through
   * the fallback.
   *
   * **The list must contain every mount that is a path ancestor of anything you
   * resolve.** Build it with
   * `getVolumeMountPoints({ includeSystemVolumes: true })` rather than by hand.
   * On Linux btrfs an incomplete list produces a plausible wrong answer instead
   * of an error: a path resolves to the deepest **supplied** btrfs ancestor, so
   * omitting a deeper btrfs mount makes the path look like a nested subvolume
   * of a shallower one, and `subvolumeRoot` is computed against the wrong mount.
   * Note also that this enumeration omits file mount targets, so add any exact
   * file bind-mount path you need to resolve.
   */
  mountPoints?: MountPoint[];
  /**
   * Timeout in milliseconds for filesystem operations.
   *
   * Disable timeouts by setting this to 0.
   * On macOS, volume queries use detached native threads even with a zero
   * timeout, so a stalled query does not prevent explicit `process.exit()`.
   * A pending query still keeps the event loop alive during normal operation.
   *
   * This bounds each single-volume operation — `getVolumeMetadata()`,
   * `getVolumeMetadataForPath()`, `getMountPointForPath()` — and mount point
   * enumeration. It is **not** one global deadline for
   * `getAllVolumeMetadata()`, which applies it to enumeration and to each
   * per-volume call separately.
   *
   * Sub-operations that must not consume a whole budget derive a smaller one
   * from it: the per-mount-point health probe during enumeration takes a
   * fraction, and the opt-in ZFS GUID queries reserve time for teardown.
   * Raising `timeoutMs` raises both.
   *
   * On Windows the native layer enforces this itself rather than as one
   * deadline around enumeration, so the health probe there keeps the full
   * value instead of a fraction. In `getVolumeMountPoints()` it bounds the
   * whole batch of per-drive checks, and every call that touches a volume is
   * inside one: the `FindFirstFileExW` probe behind `status`, and the
   * `GetVolumeInformationW` query behind `fstype` and `isReadOnly`. A drive
   * that answers the probe and then stalls reports `status: "timeout"` rather
   * than hanging the call: `status` covers the whole check, not just the
   * probe. A volume query that *answers* unsuccessfully is a different case
   * and is unchanged — the drive stays `"healthy"`, `fstype` is absent, and
   * `isReadOnly` falls back to `false`, so treat `isReadOnly` as meaningful
   * only when `fstype` is present.
   *
   * `getVolumeMetadata()` on Windows is different: its later native calls
   * have no deadline of their own, so only the TypeScript timeout above
   * bounds the promise. A stuck native worker stays held after it rejects,
   * because Windows cancellation is driver-dependent. Repeated checks of one
   * drive are coalesced, so polling a dead share does not accumulate them.
   *
   * @see {@link getTimeoutMsDefault}.
   */
  timeoutMs: number;

  /**
   * Maximum number of concurrent filesystem operations.
   *
   * Defaults to `UV_THREADPOOL_SIZE` plus a little headroom (so 7 unless the
   * pool was raised), capped by
   * {@link https://nodejs.org/api/os.html#osavailableparallelism | availableParallelism}.
   * Filesystem work runs on libuv's
   * shared, FIFO-queued thread pool rather than one thread per core, so this
   * limit tracks that pool: it bounds how deeply this library can queue ahead
   * of unrelated IO in the host application.
   * macOS volume queries instead use a separate executor with at most four
   * executing native jobs; this option does not expand that executor.
   *
   * Raise it for marginally faster enumeration at the cost of host-application
   * latency, or raise `UV_THREADPOOL_SIZE` (before any IO happens) to lift
   * both.
   */
  maxConcurrency: number;

  /**
   * Mount point pathnames matching any of these glob patterns will have
   * {@link MountPoint.isSystemVolume} set to true.
   *
   * Matching runs on every platform. The defaults describe POSIX system paths,
   * which no Windows drive letter matches.
   *
   * @see {@link SystemPathPatternsDefault} for the default value
   */
  systemPathPatterns: string[];

  /**
   * Volumes whose filesystem type exactly equals any of these strings will
   * have {@link MountPoint.isSystemVolume} set to true.
   *
   * Unlike {@link systemPathPatterns}, these are compared literally: glob
   * patterns are **not** supported. FUSE subtypes must be spelled in full
   * (`"fuse.lxcfs"`, not `"fuse"`).
   *
   * Matching runs on every platform. The defaults are POSIX pseudo-filesystems,
   * so nothing matches a Windows volume unless you override this — note that
   * `["NTFS"]` would mark every NTFS drive a system volume.
   *
   * @see {@link SystemFsTypesDefault} for the default value
   */
  systemFsTypes: string[];

  /**
   * On Linux, use the first mount point table in this array that is readable.
   *
   * @see {@link LinuxMountTablePathsDefault} for the default values
   */
  linuxMountTablePaths: string[];

  /**
   * Filesystem types that indicate network/remote volumes.
   *
   * @see {@link NetworkFsTypesDefault} for the default value
   */
  networkFsTypes: string[];

  /**
   * Should system volumes be included in result arrays? Defaults to true on
   * Windows and false elsewhere.
   */
  includeSystemVolumes: boolean;

  /**
   * Skip the detailed (potentially blocking) volume queries for network
   * volumes. Defaults to false.
   *
   * When enabled, remote volumes return shallow metadata derived from the
   * mount table or mount-point enumeration instead of probing the volume:
   * `size`/`used`/`available`, `label`, and `uuid` are omitted, and `remote`
   * is true.
   *
   * - On Linux, `getVolumeMetadata()` detects remote volumes from the mount
   *   table (which never touches the mount point itself) and returns
   *   `status: "unknown"` without any filesystem IO on the volume.
   * - On macOS and Windows, single-volume `getVolumeMetadata()` calls cannot
   *   cheaply detect remote-ness up front, so only `getAllVolumeMetadata()`
   *   honors this option there, using the fstype from mount-point
   *   enumeration matched against {@link Options.networkFsTypes}. Note that
   *   Windows drive letters mapped to network shares report the remote
   *   server's filesystem (typically `NTFS`), so mapped drives may still be
   *   probed. `timeoutMs` bounds each single-volume metadata call (applied per
   *   volume by `getAllVolumeMetadata()`, not as one global deadline) and
   *   native drive checks use adaptive Windows callback-pool capacity, but a
   *   blocked OS request may continue in the background because cancellation is
   *   provider-dependent.
   * - Path resolution ({@link getVolumeMetadataForPath},
   *   {@link getMountPointForPath}) skips `stat()`ing remote mount points
   *   that are not path ancestors of the target, so a dead network mount
   *   cannot hang lookups for unrelated local paths.
   */
  skipNetworkVolumes: boolean;

  /**
   * On Linux ZFS volumes, query the external `zfs` and `zpool` commands for
   * their authoritative 64-bit GUID properties and expose them as
   * {@link VolumeMetadata.zfsDatasetGuid} and
   * {@link VolumeMetadata.zfsPoolGuid}.
   *
   * Defaults to `false`. Enabling this adds subprocess overhead and requires
   * the OpenZFS command-line tools. Query failures leave the optional fields
   * undefined without failing the metadata request.
   */
  includeZfsGuids?: boolean;
}

/**
 * Options after defaults have been applied.
 *
 * `mountPoints` remains optional because it is caller-provided cached data,
 * not a defaulted setting.
 */
export type ResolvedOptions = Options &
  Required<Pick<Options, "includeZfsGuids">>;
