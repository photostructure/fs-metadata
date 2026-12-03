// src/darwin/owner_only.cpp
//
// Owner-only permissions: owned by the effective user, mode 0600 for a file
// or 0700 for a directory, and no extended ACL entries.
//
// chmod leaves ACL entries alone, and the kernel copies a directory's
// inheritable entries onto every file and directory created inside it, so a
// 0600 file can still be readable by everyone. Therefore:
// - setOwnerOnly sets the mode and removes the ACL in one fchmodx_np call
//   (what `chmod -N` does, without starting a process);
// - the create calls pass openx_np/mkdirx_np an empty ACL flagged
//   ACL_FLAG_NO_INHERIT, which makes the kernel copy no entries from the
//   parent, so the new entry never has one.
//
// exFAT keeps no ACLs: _PC_EXTENDED_SECURITY_NP is 0, openx_np fails with
// EINVAL, and fchmodx_np with ENOTSUP (measured). On a volume mounted
// noowners (external HFS+ drives often are), every user counts as the
// owner, so mode bits restrict no one. Each operation checks
// _PC_EXTENDED_SECURITY_NP and MNT_IGNORE_OWNERSHIP before changing
// anything, and rejects either with ENOTSUP. The work runs on a
// libuv thread; src/owner_only.ts checks the paths and turns a failed
// read-back into ERR_OWNER_ONLY_VERIFY.

#include "../common/owner_only.h"
#include "../common/fd_guard.h"
#include "../common/shutdown.h"

#include <cerrno>
#include <exception>
#include <fcntl.h>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <sys/acl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <type_traits>
#include <unistd.h>
#include <utility>
#include <uv.h>

namespace FSMeta {

namespace {

// A failure reported to JavaScript as a Node.js system error.
struct SystemError : std::exception {
  SystemError(int error, const char *syscall, const char *detail = nullptr)
      : error(error), syscall(syscall), detail(detail) {}
  int error; // errno
  const char *syscall;
  const char *detail; // replaces libuv's description when set
};

[[noreturn]] void ThrowErrno(const char *syscall) {
  throw SystemError(errno, syscall);
}

struct AclDeleter {
  void operator()(acl_t acl) const { acl_free(acl); }
};
using AclPtr = std::unique_ptr<std::remove_pointer_t<acl_t>, AclDeleter>;

struct FilesecDeleter {
  void operator()(filesec_t fsec) const { filesec_free(fsec); }
};
using FilesecPtr =
    std::unique_ptr<std::remove_pointer_t<filesec_t>, FilesecDeleter>;

constexpr mode_t FileMode = 0600;
constexpr mode_t DirectoryMode = 0700;
// The permission bits, with setuid, setgid, and sticky.
constexpr mode_t PermissionBits = 07777;

// Throws ENOTSUP unless `supported`, a _PC_EXTENDED_SECURITY_NP value, says
// the volume keeps ACLs.
void RequireAcls(long supported, const char *syscall) {
  if (supported < 0) {
    ThrowErrno(syscall);
  }
  if (supported == 0) {
    throw SystemError(ENOTSUP, syscall,
                      "volume does not keep ACLs "
                      "(_PC_EXTENDED_SECURITY_NP is 0)");
  }
}

// Throws ENOTSUP when the volume ignores ownership (mounted noowners, Get
// Info's "Ignore ownership on this volume"): every user counts as the owner
// there, so the owner's mode bits restrict no one. `fs` is the volume's
// statfs, and `result` the call's return value.
void RequireOwnership(int result, const struct statfs &fs,
                      const char *syscall) {
  if (result != 0) {
    ThrowErrno(syscall);
  }
  if ((fs.f_flags & MNT_IGNORE_OWNERSHIP) != 0) {
    throw SystemError(ENOTSUP, syscall,
                      "volume ignores file ownership (mounted noowners)");
  }
}

// Throws ENOTSUP unless the volume holding `parent`, where a new entry will
// be created, keeps ACLs and honors ownership.
void RequireOwnerOnlyParent(const std::string &parent) {
  RequireAcls(pathconf(parent.c_str(), _PC_EXTENDED_SECURITY_NP), "pathconf");
  struct statfs fs{};
  RequireOwnership(statfs(parent.c_str(), &fs), fs, "statfs");
}

FilesecPtr NewFilesec() {
  FilesecPtr fsec(filesec_init());
  if (!fsec) {
    ThrowErrno("filesec_init");
  }
  return fsec;
}

// Security for a new entry: `mode`, and an empty ACL whose
// ACL_FLAG_NO_INHERIT keeps the parent's inheritable entries off it.
FilesecPtr NoInheritFilesec(mode_t mode) {
  const AclPtr acl(acl_init(0));
  if (!acl) {
    ThrowErrno("acl_init");
  }
  acl_flagset_t flags = nullptr;
  if (acl_get_flagset_np(acl.get(), &flags) != 0) {
    ThrowErrno("acl_get_flagset_np");
  }
  if (acl_add_flag_np(flags, ACL_FLAG_NO_INHERIT) != 0) {
    ThrowErrno("acl_add_flag_np");
  }
  FilesecPtr fsec = NewFilesec();
  acl_t raw = acl.get(); // copied into the filesec
  if (filesec_set_property(fsec.get(), FILESEC_ACL,
                           static_cast<const void *>(&raw)) != 0 ||
      filesec_set_property(fsec.get(), FILESEC_MODE, &mode) != 0) {
    ThrowErrno("filesec_set_property");
  }
  return fsec;
}

// Whether the entry open as `fd` is owned by the effective user, has exactly
// `mode` (no setuid, setgid, or sticky bit), and has no ACL entries.
bool IsOwnerOnly(int fd, mode_t mode) {
  struct stat st{};
  if (fstat(fd, &st) != 0) {
    ThrowErrno("fstat");
  }
  if (st.st_uid != geteuid() || (st.st_mode & PermissionBits) != mode) {
    return false;
  }
  const AclPtr acl(acl_get_fd_np(fd, ACL_TYPE_EXTENDED));
  if (!acl) {
    // ENOENT: the entry has no ACL.
    if (errno == ENOENT) {
      return true;
    }
    ThrowErrno("acl_get_fd_np");
  }
  acl_entry_t entry = nullptr;
  return acl_get_entry(acl.get(), ACL_FIRST_ENTRY, &entry) != 0;
}

bool CreateFileOwnerOnly(const std::string &path, const std::string &parent) {
  RequireOwnerOnlyParent(parent);
  const FilesecPtr fsec = NoInheritFilesec(FileMode);
  // O_EXCL fails on any existing entry, a dangling symlink included, so a
  // link cannot redirect the create.
  const FdGuard fd(openx_np(
      path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, fsec.get()));
  if (!fd.isValid()) {
    ThrowErrno("openx_np");
  }
  // The umask applied to the mode at creation.
  if (fchmod(fd.get(), FileMode) != 0) {
    ThrowErrno("fchmod");
  }
  return IsOwnerOnly(fd.get(), FileMode);
}

bool CreateDirectoryOwnerOnly(const std::string &path,
                              const std::string &parent) {
  RequireOwnerOnlyParent(parent);
  if (mkdirx_np(path.c_str(), NoInheritFilesec(DirectoryMode).get()) != 0) {
    ThrowErrno("mkdirx_np");
  }
  // The umask applied to the mode at creation and may have removed the
  // owner's read bit, which the open below needs, so the mode is set by
  // name first. AT_SYMLINK_NOFOLLOW acts on a symlink itself, never its
  // target, if the name was replaced by one.
  if (fchmodat(AT_FDCWD, path.c_str(), DirectoryMode, AT_SYMLINK_NOFOLLOW) !=
      0) {
    ThrowErrno("fchmodat");
  }
  const FdGuard fd(
      open(path.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  if (!fd.isValid()) {
    ThrowErrno("open");
  }
  return IsOwnerOnly(fd.get(), DirectoryMode);
}

bool SetOwnerOnlyPermissions(const std::string &path) {
  // O_NOFOLLOW refuses a final symlink with ELOOP, and O_NONBLOCK keeps a
  // FIFO without a writer from blocking the open. The set and the read-back
  // both use this descriptor, so they act on the same entry.
  const FdGuard fd(
      open(path.c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC));
  if (!fd.isValid()) {
    ThrowErrno("open");
  }
  RequireAcls(fpathconf(fd.get(), _PC_EXTENDED_SECURITY_NP), "fpathconf");
  struct statfs fs{};
  RequireOwnership(fstatfs(fd.get(), &fs), fs, "fstatfs");
  struct stat st{};
  if (fstat(fd.get(), &st) != 0) {
    ThrowErrno("fstat");
  }
  const mode_t mode = S_ISDIR(st.st_mode) ? DirectoryMode : FileMode;
  const FilesecPtr fsec = NewFilesec();
  if (filesec_set_property(fsec.get(), FILESEC_MODE, &mode) != 0 ||
      filesec_set_property(fsec.get(), FILESEC_ACL, _FILESEC_REMOVE_ACL) != 0) {
    ThrowErrno("filesec_set_property");
  }
  if (fchmodx_np(fd.get(), fsec.get()) != 0) {
    ThrowErrno("fchmodx_np");
  }
  return IsOwnerOnly(fd.get(), mode);
}

// Runs one operation on a libuv thread. Resolves with whether the
// permissions read back matched, or rejects with a Node.js-style system
// error.
class OwnerOnlyWorker : public SafeAsyncWorker {
public:
  OwnerOnlyWorker(Napi::Env env, std::string path,
                  std::function<bool(const std::string &)> operation)
      : SafeAsyncWorker(env), path_(std::move(path)),
        operation_(std::move(operation)),
        deferred_(Napi::Promise::Deferred::New(env)) {}

  Napi::Promise Promise() const { return deferred_.Promise(); }

  void Execute() override {
    try {
      matched_ = operation_(path_);
    } catch (const SystemError &e) {
      error_ = e;
    }
  }

  void OnOK() override {
    Napi::Env env = Env();
    Napi::HandleScope scope(env);
    if (!error_) {
      SafeResolve(deferred_, Napi::Boolean::New(env, matched_));
      return;
    }
    // Shaped like a Node.js fs error: "CODE: description, syscall 'path'".
    const int uvCode = uv_translate_sys_error(error_->error);
    const std::string code = uv_err_name(uvCode);
    const std::string description =
        error_->detail != nullptr ? error_->detail : uv_strerror(uvCode);
    auto error =
        Napi::Error::New(env, code + ": " + description + ", " +
                                  error_->syscall + " '" + path_ + "'");
    error.Set("code", code);
    error.Set("errno", Napi::Number::New(env, uvCode));
    error.Set("syscall", error_->syscall);
    error.Set("path", path_);
    SafeReject(deferred_, error.Value());
  }

  void OnError(const Napi::Error &e) override {
    Napi::HandleScope scope(Env());
    SafeReject(deferred_, e.Value());
  }

private:
  const std::string path_;
  const std::function<bool(const std::string &)> operation_;
  Napi::Promise::Deferred deferred_;
  bool matched_ = false;
  std::optional<SystemError> error_;
};

// Queues `operation` on the path in info[0], which src/owner_only.ts has
// checked.
Napi::Value Queue(const Napi::CallbackInfo &info,
                  std::function<bool(const std::string &)> operation) {
  auto *worker = new OwnerOnlyWorker(
      info.Env(), info[0].As<Napi::String>().Utf8Value(), std::move(operation));
  const Napi::Promise promise = worker->Promise();
  worker->Queue();
  return promise;
}

} // anonymous namespace

Napi::Value CreateOwnerOnlyFile(const Napi::CallbackInfo &info) {
  return Queue(info, [parent = info[1].As<Napi::String>().Utf8Value()](
                         const std::string &path) {
    return CreateFileOwnerOnly(path, parent);
  });
}

Napi::Value CreateOwnerOnlyDirectory(const Napi::CallbackInfo &info) {
  return Queue(info, [parent = info[1].As<Napi::String>().Utf8Value()](
                         const std::string &path) {
    return CreateDirectoryOwnerOnly(path, parent);
  });
}

Napi::Value SetOwnerOnly(const Napi::CallbackInfo &info) {
  return Queue(info, SetOwnerOnlyPermissions);
}

} // namespace FSMeta
