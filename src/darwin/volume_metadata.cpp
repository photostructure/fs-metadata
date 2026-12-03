// src/darwin/volume_metadata.cpp
// Thread-safe implementation with DiskArbitration mutex synchronization

#include "../common/debug_log.h"
#include "../common/fd_guard.h"
#include "../common/path_security.h"
#include "../common/volume_utils.h"
#include "./da_mutex.h"
#include "./fs_meta.h"
#include "./raii_utils.h"
#include "./system_volume.h"

#include <CoreFoundation/CoreFoundation.h>
#include <DiskArbitration/DiskArbitration.h>
#include <cstring> // For strlen()
#include <fcntl.h> // For open(), O_RDONLY, O_DIRECTORY, O_CLOEXEC
#include <memory>
#include <mutex>
#include <string>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/statvfs.h>
#include <unistd.h>

namespace FSMeta {

// Helper function to convert CFString to std::string
static std::string CFStringToString(CFStringRef cfString) {
  if (!cfString) {
    return "";
  }

  CFIndex length = CFStringGetLength(cfString);
  if (length == 0) {
    return "";
  }

  // Check for overflow when calculating buffer size
  CFIndex maxSize =
      CFStringGetMaximumSizeForEncoding(length, kCFStringEncodingUTF8);
  if (maxSize == kCFNotFound || maxSize > INT_MAX - 1) {
    return "";
  }
  maxSize += 1; // For null terminator

  std::string result(maxSize, '\0');

  Boolean success =
      CFStringGetCString(cfString, &result[0], maxSize, kCFStringEncodingUTF8);
  if (!success) {
    // Log the failure for debugging
    // Common reasons: encoding issue, buffer too small, or malformed string
    DEBUG_LOG("[CFStringToString] Conversion failed - likely encoding issue or "
              "buffer too small");
    DEBUG_LOG("[CFStringToString] maxSize: %ld, string length: %ld", maxSize,
              CFStringGetLength(cfString));
    return "";
  }

  // CFStringGetCString guarantees null termination on success, so strlen is
  // safe here. The buffer was sized with GetMaximumSizeForEncoding + 1.
  result.resize(strlen(result.c_str()));
  return result;
}

class GetVolumeMetadataWorker : public NativeJob {
public:
  explicit GetVolumeMetadataWorker(const VolumeMetadataOptions &options)
      : NativeJob(options.timeoutMs), mountPoint(options.mountPoint) {}

  void Execute() override {
    DEBUG_LOG("[GetVolumeMetadataWorker] Executing for mount point: %s",
              mountPoint.c_str());
    if (IsCancelled()) {
      // Avoid kicking off blocking IOKit/DA calls during env teardown.
      SetError("fs-metadata: shutdown in progress");
      return;
    }
    try {
      // Validate and canonicalize mount point using realpath()
      // This follows Apple's Secure Coding Guide recommendations
      std::string error;
      int errorCode = 0;
      std::string validated_mount_point =
          ValidatePathForRead(mountPoint, error, &errorCode);
      if (validated_mount_point.empty()) {
        SetError(error, errorCode, "realpath", mountPoint);
        return;
      }

      // Use validated path for all subsequent operations
      DEBUG_LOG("[GetVolumeMetadataWorker] Using validated mount point: %s",
                validated_mount_point.c_str());

      // Temporarily store original mountPoint and replace with validated one
      std::string original_mount_point = mountPoint;
      mountPoint = validated_mount_point;

      if (!GetBasicVolumeInfo(original_mount_point)) {
        mountPoint = original_mount_point; // Restore for error reporting
        return;
      }
      GetDiskArbitrationInfoSafe();

      // Restore original for consistency
      mountPoint = original_mount_point;
    } catch (const std::exception &e) {
      DEBUG_LOG("[GetVolumeMetadataWorker] Exception: %s", e.what());
      SetError(e.what());
    }
  }

private:
  std::string mountPoint;
  VolumeMetadata metadata;
  uint32_t f_flags_ = 0;

  Napi::Value ToValue(Napi::Env env) override { return metadata.ToObject(env); }

  bool GetBasicVolumeInfo(const std::string &requestedMountPoint) {
    DEBUG_LOG("[GetVolumeMetadataWorker] Getting basic volume info for: %s",
              mountPoint.c_str());

    // Use file descriptors to prevent TOCTOU race conditions
    // Open the mount point directory with O_DIRECTORY to ensure it's a
    // directory
    // O_CLOEXEC: Prevent fd leak to child processes on fork/exec
    int fd = open(mountPoint.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) {
      int error = errno;
      DEBUG_LOG("[GetVolumeMetadataWorker] open failed: %s (%d)",
                strerror(error), error);
      SetError(CreatePathErrorMessage("open", requestedMountPoint, error),
               error, "open", requestedMountPoint);
      return false;
    }

    // RAII wrapper for file descriptor to ensure it's always closed
    FdGuard fd_guard(fd);

    struct statvfs vfs;
    struct statfs fs;

    // Use fstatvfs and fstatfs on the file descriptor to prevent TOCTOU
    // The fd holds a reference to the filesystem, preventing mount changes
    if (fstatvfs(fd, &vfs) != 0) {
      int error = errno;
      DEBUG_LOG("[GetVolumeMetadataWorker] fstatvfs failed: %s (%d)",
                strerror(error), error);
      SetError(CreatePathErrorMessage("fstatvfs", requestedMountPoint, error),
               error, "fstatvfs", requestedMountPoint);
      return false;
    }

    if (fstatfs(fd, &fs) != 0) {
      int error = errno;
      DEBUG_LOG("[GetVolumeMetadataWorker] fstatfs failed: %s (%d)",
                strerror(error), error);
      SetError(CreatePathErrorMessage("fstatfs", requestedMountPoint, error),
               error, "fstatfs", requestedMountPoint);
      return false;
    }

    // fd_guard will automatically close the file descriptor when this function
    // returns

    // Calculate sizes using uint64_t to prevent overflow
    const uint64_t blockSize = vfs.f_frsize ? vfs.f_frsize : vfs.f_bsize;
    const uint64_t totalBlocks = static_cast<uint64_t>(vfs.f_blocks);
    const uint64_t availBlocks = static_cast<uint64_t>(vfs.f_bavail);
    const uint64_t freeBlocks = static_cast<uint64_t>(vfs.f_bfree);

    // Check for overflow before multiplication
    if (WouldOverflow(blockSize, totalBlocks)) {
      SetError("Total volume size calculation would overflow");
      return false;
    }
    if (WouldOverflow(blockSize, availBlocks)) {
      SetError("Available space calculation would overflow");
      return false;
    }
    if (WouldOverflow(blockSize, freeBlocks)) {
      SetError("Free space calculation would overflow");
      return false;
    }

    const uint64_t totalSize = blockSize * totalBlocks;
    const uint64_t availableSize = blockSize * availBlocks;
    const uint64_t usedSize = blockSize * (totalBlocks - freeBlocks);

    // Convert to double for JavaScript compatibility
    metadata.size = static_cast<double>(totalSize);
    metadata.available = static_cast<double>(availableSize);
    metadata.used = static_cast<double>(usedSize);

    metadata.fstype = fs.f_fstypename;
    metadata.mountFrom = fs.f_mntfromname;
    metadata.mountName = fs.f_mntonname;
    metadata.isReadOnly = (fs.f_flags & MNT_RDONLY) != 0;
    // Store flags for ClassifyMacVolume in GetDiskArbitrationInfoSafe()
    f_flags_ = fs.f_flags;
    // Preliminary flag-only check; upgraded by ClassifyMacVolume
    auto flagResult = ClassifyMacVolumeByFlags(fs.f_flags);
    metadata.isSystemVolume = flagResult.isSystemVolume;
    // statfs has read the volume, so it is accessible. A DiskArbitration
    // failure below lowers this to "partial": the uuid, label, or role it
    // would have supplied are missing.
    metadata.status = "healthy";

    DEBUG_LOG("[GetVolumeMetadataWorker] Volume info - size: %.0f, available: "
              "%.0f, used: %.0f",
              metadata.size, metadata.available, metadata.used);
    return true;
  }

  void GetDiskArbitrationInfoSafe() {
    DEBUG_LOG("[GetVolumeMetadataWorker] Getting Disk Arbitration info for: %s",
              mountPoint.c_str());

    if (IsCancelled()) {
      // Avoid starting another uncancellable OS call after the request has
      // timed out or its environment has begun teardown.
      metadata.status = "partial";
      metadata.error = "shutdown in progress";
      return;
    }

    // Check if this is a network filesystem
    if (metadata.fstype == "smbfs" || metadata.fstype == "nfs" ||
        metadata.fstype == "afpfs" || metadata.fstype == "webdav") {
      metadata.remote = true;
      return;
    }

    // DiskArbitration knows only disk devices. A volume mounted from anything
    // else (devfs, an autofs map such as "map auto_home", an FSKit mount such
    // as Xcode's devicefs) has no DA record, so statfs has already supplied
    // all there is, and ClassifyMacVolume would add nothing to the flag-only
    // classification above.
    if (metadata.mountFrom.rfind("/dev/", 0) != 0) {
      return;
    }

    // THREAD SAFETY NOTE:
    // Apple's DiskArbitration Programming Guide recommends scheduling DASession
    // on a run loop or dispatch queue before using it. We use a dedicated
    // serial dispatch queue (not the main queue) to avoid deadlock in Node.js
    // context while following Apple's documented usage pattern.
    //
    // The mutex serializes DA operations across worker threads for extra
    // safety.
    auto lock = LockDiskArbitration(*this);
    if (IsCancelled())
      return;

    // Create session with RAII wrapper that handles unscheduling before release
    DASessionRAII session(DASessionCreate(kCFAllocatorDefault));
    if (!session.isValid()) {
      DEBUG_LOG("[GetVolumeMetadataWorker] Failed to create DA session");
      metadata.status = "partial";
      metadata.error = "Failed to create DA session";
      return;
    }

    // Schedule session on a dedicated serial dispatch queue
    // This follows Apple's documented pattern: create session, schedule it, use
    // it. We use a background queue (not main queue) to avoid deadlock in
    // Node.js. The RAII wrapper will automatically unschedule in its
    // destructor.
    //
    // NOTE: This static dispatch queue is intentionally never released.
    // It's a singleton that lives for the process lifetime. The queue is
    // lightweight (just a reference to GCD's internal structures), and
    // releasing it on module unload could race with in-flight operations.
    // This pattern is standard for long-lived queues in macOS applications.
    static dispatch_queue_t da_queue =
        dispatch_queue_create("com.photostructure.fs-metadata.diskarbitration",
                              DISPATCH_QUEUE_SERIAL);

    session.scheduleOnQueue(da_queue);

    try {
      // Classify volume using mount flags + APFS role
      auto classification = ClassifyMacVolume(metadata.mountFrom.c_str(),
                                              f_flags_, session.get());
      metadata.isSystemVolume =
          metadata.isSystemVolume || classification.isSystemVolume;
      metadata.volumeRole = classification.role;

      CFReleaser<DADiskRef> disk(DADiskCreateFromBSDName(
          kCFAllocatorDefault, session.get(), metadata.mountFrom.c_str()));

      if (!disk.isValid()) {
        DEBUG_LOG("[GetVolumeMetadataWorker] Failed to create disk reference");
        metadata.status = "partial";
        metadata.error = "Failed to create disk reference";
        // RAII wrapper will automatically unschedule on function exit
        return;
      }

      // Now safe to call DADiskCopyDescription with properly scheduled session
      CFReleaser<CFDictionaryRef> description(
          DADiskCopyDescription(disk.get()));
      if (!description.isValid()) {
        DEBUG_LOG("[GetVolumeMetadataWorker] Failed to get disk description");
        metadata.status = "partial";
        metadata.error = "Failed to get disk description";
        // RAII wrapper will automatically unschedule on function exit
        return;
      }

      // Process description immediately
      ProcessDiskDescription(description.get());

    } catch (const std::exception &e) {
      DEBUG_LOG("[GetVolumeMetadataWorker] Exception: %s", e.what());
      metadata.status = "partial";
      metadata.error = e.what();
    }

    // RAII wrapper automatically unschedules and releases session here
  }

  void ProcessDiskDescription(CFDictionaryRef description) {
    DEBUG_LOG("[GetVolumeMetadataWorker] Processing disk description");
    if (!description) {
      DEBUG_LOG("[GetVolumeMetadataWorker] Invalid disk description");
      metadata.status = "partial";
      metadata.error = "Invalid disk description";
      return;
    }

    // Get volume name/label
    if (CFStringRef volumeName = (CFStringRef)CFDictionaryGetValue(
            description, kDADiskDescriptionVolumeNameKey)) {
      metadata.label = CFStringToString(volumeName);
    }

    // Get UUID
    if (CFUUIDRef uuid = (CFUUIDRef)CFDictionaryGetValue(
            description, kDADiskDescriptionVolumeUUIDKey)) {
      CFReleaser<CFStringRef> uuidString(
          CFUUIDCreateString(kCFAllocatorDefault, uuid));
      if (uuidString.isValid()) {
        metadata.uuid = CFStringToString(uuidString.get());
      }
    }

    ProcessNetworkVolume(description);
  }

  void ProcessNetworkVolume(CFDictionaryRef description) {
    DEBUG_LOG("[GetVolumeMetadataWorker] Processing network volume");
    CFBooleanRef isNetworkVolume = (CFBooleanRef)CFDictionaryGetValue(
        description, kDADiskDescriptionVolumeNetworkKey);
    if (isNetworkVolume) {
      metadata.remote = CFBooleanGetValue(isNetworkVolume);
    }

    CFURLRef url = (CFURLRef)CFDictionaryGetValue(
        description, kDADiskDescriptionVolumePathKey);
    if (!url) {
      metadata.status = "partial";
      metadata.error = "Volume path not available in disk description";
      return;
    }
    CFReleaser<CFStringRef> urlString(
        CFURLCopyFileSystemPath(url, kCFURLPOSIXPathStyle));
    if (!urlString.isValid()) {
      metadata.status = "partial";
      metadata.error = "Failed to get filesystem path from volume URL";
      return;
    }

    DEBUG_LOG("[GetVolumeMetadataWorker] URL path: %s",
              CFStringToString(urlString.get()).c_str());
    metadata.uri = CFStringToString(urlString.get());
  }
};

Napi::Value GetVolumeMetadata(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  DEBUG_LOG("[GetVolumeMetadata] called");

  // Reject bad input with a JS TypeError before constructing the worker: a
  // plain C++ exception thrown from this function is not translated by
  // node-addon-api and aborts the process.
  if (info.Length() < 1 || !info[0].IsObject()) {
    throw Napi::TypeError::New(env, "Expected options object with mountPoint");
  }
  auto options = VolumeMetadataOptions::FromObject(info[0].As<Napi::Object>());

  return QueueNativeJob(env,
                        std::make_shared<GetVolumeMetadataWorker>(options));
}

} // namespace FSMeta
