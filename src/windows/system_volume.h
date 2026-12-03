// src/windows/system_volume.h
#pragma once
#include "../common/debug_log.h"
#include "windows_arch.h"
#include <shlobj.h> // For SHGetFolderPathW and CSIDL constants
#include <string>

namespace FSMeta {

// Check if a mount point is the Windows system volume: the drive root
// containing the Windows directory (via SHGetFolderPathW/CSIDL_WINDOWS). The
// TypeScript layer adds a redundant %SystemDrive% check (see
// src/system_volume.ts).
//
// The whole root is compared, not just the drive letter: a volume mounted at
// a folder such as C:\Volumes\Photos is a different volume from C:\. The
// comparison is by name, so the system volume mounted a second time at a
// folder is not recognized there; asking the mount manager for both volume
// GUIDs would be, but that call has not been measured against a stalled
// network drive, and this runs outside the timed drive check.
//
// GetVolumeInformationW capability flags deliberately play no part here:
// 0x00100000 and 0x00200000 are FILE_SEQUENTIAL_WRITE_ONCE and
// FILE_SUPPORTS_TRANSACTIONS — not "system volume" indicators — and
// FILE_SUPPORTS_TRANSACTIONS is set on every local NTFS volume, so keying
// off them marked every NTFS data drive as a system volume.
inline bool IsSystemVolume(const std::wstring &drive) {
  WCHAR systemRoot[MAX_PATH];
  if (SUCCEEDED(
          SHGetFolderPathW(nullptr, CSIDL_WINDOWS, nullptr, 0, systemRoot))) {
    WCHAR rootPath[4];
    wcsncpy_s(rootPath, systemRoot, 3);
    rootPath[3] = L'\0';

    std::wstring root = drive;
    if (root.empty() || root.back() != L'\\') {
      root += L'\\';
    }
    if (_wcsicmp(root.c_str(), rootPath) == 0) {
      DEBUG_LOG("[IsSystemVolume] %ls is a system volume", drive.c_str());
      return true;
    }
  }

  DEBUG_LOG("[IsSystemVolume] %ls is not a system volume", drive.c_str());
  return false;
}

} // namespace FSMeta
