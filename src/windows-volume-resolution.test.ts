// src/windows-volume-resolution.test.ts
//
// Path resolution for a Windows volume mounted only at an empty NTFS folder
// (Disk Management's "Mount in the following empty NTFS folder"), such as
// C:\fs-metadata-test\exfat, which has no drive letter.
//
// Folder mounts are discovered with `mountvol` and their filesystems read from
// Win32_Volume, both independent of fs-metadata. Creating one needs an
// elevated shell, so on a host without any these tests are skipped rather than
// passed.

import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  getMountPointForPath,
  getVolumeMetadata,
  getVolumeMetadataForPath,
  getVolumeMountPoints,
} from "./index";
import { isWindows } from "./platform";
import { systemDrive } from "./test-utils/platform";

interface FolderMount {
  /** The mount folder, without a trailing backslash: C:\fs-metadata-test\exfat */
  path: string;
  /** \\?\Volume{GUID}\ */
  volume: string;
  /** Win32_Volume.FileSystem, such as "exFAT" */
  fstype: string;
}

/**
 * `mountvol` with no arguments lists each volume GUID path followed by the
 * paths it is mounted at, indented one level deeper. Only paths below a drive
 * root are folder mounts.
 */
function folderMounts(): FolderMount[] {
  if (!isWindows) return [];
  const listing = execFileSync("mountvol", { encoding: "utf8" });
  const fstypes = new Map<string, string>(
    (
      JSON.parse(
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "ConvertTo-Json -InputObject @(Get-CimInstance Win32_Volume | ForEach-Object { [pscustomobject]@{ DeviceID = $_.DeviceID; FileSystem = $_.FileSystem } })",
          ],
          { encoding: "utf8" },
        ),
      ) as { DeviceID: string; FileSystem: string | null }[]
    ).map((ea) => [ea.DeviceID, ea.FileSystem ?? ""]),
  );
  const result: FolderMount[] = [];
  // Volumes that also have a drive letter are left out: realpath() may report
  // their paths through the letter instead of the folder.
  const lettered = new Set<string>();
  let volume: string | undefined;
  for (const line of listing.split(/\r?\n/)) {
    const v = /^\s+(\\\\\?\\Volume\{[0-9a-f-]+\}\\)\s*$/i.exec(line);
    if (v != null) {
      volume = v[1];
      continue;
    }
    if (volume != null && /^\s+[a-z]:\\\s*$/i.test(line)) {
      lettered.add(volume);
      continue;
    }
    const p = /^\s+([a-z]:\\.+?)\\\s*$/i.exec(line);
    if (p?.[1] != null && volume != null) {
      result.push({
        path: p[1],
        volume,
        fstype: fstypes.get(volume) ?? "",
      });
    }
  }
  return result.filter((ea) => !lettered.has(ea.volume));
}

const mounts = folderMounts();
const describeFolderMounts = mounts.length > 0 ? describe : describe.skip;

describeFolderMounts("Windows volume mounted at a folder", () => {
  // Discovery reads every folder mount on the host, so each test checks all
  // of them rather than picking one.

  it("is listed by getVolumeMountPoints() with its own fstype", async () => {
    const all = await getVolumeMountPoints({ includeSystemVolumes: true });
    for (const m of mounts) {
      expect(all.find((ea) => ea.mountPoint === m.path)).toMatchObject({
        mountPoint: m.path,
        fstype: m.fstype,
        status: "healthy",
      });
    }
  });

  it("is not classed as the system volume just because its folder is on the system drive", async () => {
    // The system-volume check used to compare only the drive letter, so every
    // folder mount under C:\ took C:'s classification. Windows lists system
    // volumes by default, so check the flag rather than membership.
    const system = execFileSync("mountvol", [systemDrive(), "/L"], {
      encoding: "utf8",
    }).trim();
    const all = await getVolumeMountPoints({ includeSystemVolumes: true });
    for (const m of mounts.filter((ea) => ea.volume !== system)) {
      expect(all.find((ea) => ea.mountPoint === m.path)).toMatchObject({
        isSystemVolume: false,
      });
    }
  });

  it("is what getMountPointForPath() returns for the folder and its children", async () => {
    for (const m of mounts) {
      expect(await getMountPointForPath(m.path)).toBe(m.path);
      // Only children on this volume, reached through this folder. A nested
      // folder mount, or a junction into another volume, has a different
      // stat().dev; a junction resolves to a path outside the folder. An NTFS
      // volume's "System Volume Information" is listed by readdir(), but
      // realpath() fails with EPERM.
      const dev = statSync(m.path).dev;
      const children = readdirSync(m.path)
        .map((child) => join(m.path, child))
        .filter((child) => {
          try {
            return (
              statSync(child).dev === dev &&
              realpathSync.native(child).startsWith(m.path + "\\")
            );
          } catch {
            return false;
          }
        });
      for (const child of children.slice(0, 3)) {
        expect(await getMountPointForPath(child)).toBe(m.path);
      }
    }
  });

  it("reports the mounted volume's metadata, not the parent drive's", async () => {
    for (const m of mounts) {
      const guid = /\{([0-9a-f-]+)\}/i.exec(m.volume)?.[1];
      const expected = {
        mountPoint: m.path,
        fstype: m.fstype,
        uuid: guid,
        remote: false,
      };
      expect(await getVolumeMetadata(m.path)).toMatchObject(expected);
      expect(await getVolumeMetadataForPath(m.path)).toMatchObject(expected);
    }
  });
});
