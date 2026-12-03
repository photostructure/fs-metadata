// src/windows/owner_only.cpp
//
// Owner-only ACLs, built from SDDL: the owner is the process token's user
// (named explicitly, so an elevated process does not get Administrators), and
// a protected DACL ("P") holds one Allow entry for that user, Full Control
// ("FA"), inherited by a directory's children ("OICI").
//
// exFAT accepts all of these calls without an error and keeps no ACL
// (measured: _todo/20261202-owner-only-acl.md), so each operation checks
// FILE_PERSISTENT_ACLS before changing anything and reads the result back.
// The work runs on a libuv thread; src/owner_only.ts resolves the paths and
// turns a failed read-back into ERR_OWNER_ONLY_VERIFY.

// uv.h includes winsock2.h, which must precede <windows.h>.
#include <uv.h>

#include "../common/owner_only.h"
#include "../common/shutdown.h"
#include "security_utils.h"
#include "windows_arch.h"

#include <aclapi.h>
#include <cstring>
#include <functional>
#include <memory>
#include <optional>
#include <sddl.h>
#include <string>
#include <utility>
#include <vector>

namespace FSMeta {

namespace {

// A failure reported to JavaScript as a Node.js system error.
struct SystemError : std::exception {
  SystemError(int uvCode, const char *syscall, const char *detail = nullptr,
              DWORD win32Error = 0)
      : uvCode(uvCode), syscall(syscall), detail(detail),
        win32Error(win32Error) {}
  int uvCode;
  const char *syscall;
  const char *detail; // replaces libuv's description when set
  DWORD win32Error;   // 0 when the failure is not a Win32 error
};

[[noreturn]] void ThrowWin32(const char *syscall, DWORD error) {
  throw SystemError(uv_translate_sys_error(static_cast<int>(error)), syscall,
                    nullptr, error);
}

struct LocalFreeDeleter {
  void operator()(void *p) const { LocalFree(p); }
};
using LocalPtr = std::unique_ptr<void, LocalFreeDeleter>;

// The owner-only descriptor for the process token's user, parsed from
//   O:<sid>               owner: the user
//   D:P                   DACL, protected: no entries inherited from above
//   (A;OICI;FA;;;<sid>)   Allow; inherited by files and subdirectories
//                         (directories only); Full Control; the user
LocalPtr OwnerOnlyDescriptor(bool directory) {
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken)) {
    ThrowWin32("OpenProcessToken", GetLastError());
  }
  const HandleGuard token(rawToken);
  DWORD size = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &size);
  // DWORD_PTR elements keep TOKEN_USER aligned.
  std::vector<DWORD_PTR> user((size + sizeof(DWORD_PTR) - 1) /
                              sizeof(DWORD_PTR));
  if (!GetTokenInformation(token.get(), TokenUser, user.data(), size, &size)) {
    ThrowWin32("GetTokenInformation", GetLastError());
  }
  LPWSTR sid = nullptr;
  if (!ConvertSidToStringSidW(
          reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid, &sid)) {
    ThrowWin32("ConvertSidToStringSidW", GetLastError());
  }
  const LocalPtr sidText(sid);

  const std::wstring sddl = std::wstring(L"O:") + sid + L"D:P(A;" +
                            (directory ? L"OICI" : L"") + L";FA;;;" + sid +
                            L")";
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) {
    ThrowWin32("ConvertStringSecurityDescriptorToSecurityDescriptorW",
               GetLastError());
  }
  return LocalPtr(descriptor);
}

// The owner and DACL of `handle` (opened with READ_CONTROL), as a descriptor.
LocalPtr ReadSecurity(HANDLE handle) {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  const DWORD rc =
      GetSecurityInfo(handle, SE_FILE_OBJECT,
                      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                      nullptr, nullptr, nullptr, nullptr, &descriptor);
  if (rc != ERROR_SUCCESS) {
    ThrowWin32("GetSecurityInfo", rc);
  }
  return LocalPtr(descriptor);
}

// The owner and DACL in `descriptor`; both point into it. The DACL is null
// when there is none, or when it is a NULL DACL (which grants everyone
// everything).
std::pair<PSID, PACL> OwnerAndDacl(PSECURITY_DESCRIPTOR descriptor) {
  PSID owner = nullptr;
  PACL dacl = nullptr;
  BOOL present = FALSE;
  BOOL defaulted = FALSE;
  if (!GetSecurityDescriptorOwner(descriptor, &owner, &defaulted)) {
    ThrowWin32("GetSecurityDescriptorOwner", GetLastError());
  }
  if (!GetSecurityDescriptorDacl(descriptor, &present, &dacl, &defaulted)) {
    ThrowWin32("GetSecurityDescriptorDacl", GetLastError());
  }
  return {owner, present != FALSE ? dacl : nullptr};
}

// Whether `actual` holds exactly `wanted`'s owner and DACL: the same owner, a
// protected DACL, and one entry byte-identical to the entry parsed into
// `wanted`. Of the control flags only SE_DACL_PROTECTED is tested, so the
// SE_DACL_AUTO_INHERITED flag that SetNamedSecurityInfoW adds is ignored: it
// grants nothing.
bool Matches(PSECURITY_DESCRIPTOR actual, PSECURITY_DESCRIPTOR wanted) {
  const auto [owner, dacl] = OwnerAndDacl(actual);
  const auto [wantedOwner, wantedDacl] = OwnerAndDacl(wanted);
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(actual, &control, &revision)) {
    ThrowWin32("GetSecurityDescriptorControl", GetLastError());
  }
  if (owner == nullptr || EqualSid(owner, wantedOwner) == FALSE ||
      (control & SE_DACL_PROTECTED) == 0 || dacl == nullptr ||
      dacl->AceCount != 1) {
    return false;
  }
  void *ace = nullptr;
  void *wantedAce = nullptr;
  if (!GetAce(dacl, 0, &ace) || !GetAce(wantedDacl, 0, &wantedAce)) {
    ThrowWin32("GetAce", GetLastError());
  }
  const WORD size = static_cast<const ACE_HEADER *>(ace)->AceSize;
  return size == static_cast<const ACE_HEADER *>(wantedAce)->AceSize &&
         std::memcmp(ace, wantedAce, size) == 0;
}

// Throws ENOTSUP unless the volume holding `handle` keeps ACLs.
void RequireAcls(HANDLE handle) {
  DWORD flags = 0;
  if (!GetVolumeInformationByHandleW(handle, nullptr, 0, nullptr, nullptr,
                                     &flags, nullptr, 0)) {
    ThrowWin32("GetVolumeInformationByHandleW", GetLastError());
  }
  if ((flags & FILE_PERSISTENT_ACLS) == 0) {
    throw SystemError(UV_ENOTSUP, "GetVolumeInformationByHandleW",
                      "volume does not keep ACLs (no FILE_PERSISTENT_ACLS)");
  }
}

void RequireParentAcls(const std::wstring &parent) {
  const HandleGuard dir(
      CreateFileW(parent.c_str(), FILE_READ_ATTRIBUTES,
                  FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                  nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
  if (!dir) {
    ThrowWin32("CreateFileW", GetLastError());
  }
  RequireAcls(dir.get());
}

bool CreateFileOwnerOnly(const std::wstring &path, const std::wstring &parent) {
  RequireParentAcls(parent);
  const LocalPtr descriptor = OwnerOnlyDescriptor(false);
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor.get(), FALSE};
  // CREATE_NEW fails on any existing entry; FILE_FLAG_OPEN_REPARSE_POINT
  // makes that include a dangling symbolic link, which would otherwise be
  // followed, creating its target past the volume check.
  const HandleGuard file(CreateFileW(
      path.c_str(), GENERIC_WRITE | READ_CONTROL, 0, &attributes, CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!file) {
    ThrowWin32("CreateFileW", GetLastError());
  }
  return Matches(ReadSecurity(file.get()).get(), descriptor.get());
}

bool CreateDirectoryOwnerOnly(const std::wstring &path,
                              const std::wstring &parent) {
  RequireParentAcls(parent);
  const LocalPtr descriptor = OwnerOnlyDescriptor(true);
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor.get(), FALSE};
  if (!CreateDirectoryW(path.c_str(), &attributes)) {
    ThrowWin32("CreateDirectoryW", GetLastError());
  }
  const HandleGuard dir(CreateFileW(
      path.c_str(), READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      nullptr));
  if (!dir) {
    ThrowWin32("CreateFileW", GetLastError());
  }
  return Matches(ReadSecurity(dir.get()).get(), descriptor.get());
}

bool SetOwnerOnlyAcl(const std::wstring &path) {
  // Opened without following a final link, and without FILE_SHARE_DELETE so
  // the name cannot be swapped for another entry before the set below and
  // the read-back on this handle.
  const HandleGuard target(CreateFileW(
      path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!target) {
    ThrowWin32("CreateFileW", GetLastError());
  }
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(target.get(), &info)) {
    ThrowWin32("GetFileInformationByHandle", GetLastError());
  }
  if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw SystemError(UV_ELOOP, "GetFileInformationByHandle",
                      "path is a symbolic link, junction, or other reparse "
                      "point");
  }
  RequireAcls(target.get());

  const LocalPtr descriptor = OwnerOnlyDescriptor(
      (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0);
  const auto [owner, dacl] = OwnerAndDacl(descriptor.get());
  // Setting the owner needs WRITE_OWNER, which an owner granted only Modify
  // lacks (as under C:\tmp), so it is set only when someone else owns the
  // entry.
  const LocalPtr before = ReadSecurity(target.get());
  const PSID currentOwner = OwnerAndDacl(before.get()).first;
  const bool setOwner =
      currentOwner == nullptr || EqualSid(currentOwner, owner) == FALSE;
  // The named call, unlike SetSecurityInfo on the handle, also replaces the
  // entries a directory's existing children inherited.
  SECURITY_INFORMATION which =
      DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
  if (setOwner) {
    which |= OWNER_SECURITY_INFORMATION;
  }
  std::wstring name = path; // SetNamedSecurityInfoW takes a non-const LPWSTR
  const DWORD rc =
      SetNamedSecurityInfoW(name.data(), SE_FILE_OBJECT, which,
                            setOwner ? owner : nullptr, nullptr, dacl, nullptr);
  if (rc != ERROR_SUCCESS) {
    ThrowWin32("SetNamedSecurityInfoW", rc);
  }
  return Matches(ReadSecurity(target.get()).get(), descriptor.get());
}

// Runs one operation on a libuv thread. Resolves with whether the ACL read
// back matched, or rejects with a Node.js-style system error.
class OwnerOnlyWorker : public SafeAsyncWorker {
public:
  OwnerOnlyWorker(Napi::Env env, std::string path,
                  std::function<bool(const std::wstring &)> operation)
      : SafeAsyncWorker(env), path_(std::move(path)),
        operation_(std::move(operation)),
        deferred_(Napi::Promise::Deferred::New(env)) {}

  Napi::Promise Promise() const { return deferred_.Promise(); }

  void Execute() override {
    try {
      matched_ = operation_(SecurityUtils::SafeStringToWide(path_));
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
    // Shaped like a Node.js fs error: "CODE: description, syscall 'path'",
    // with the Win32 code, which libuv may have mapped to UNKNOWN.
    const std::string code = uv_err_name(error_->uvCode);
    std::string description = error_->detail != nullptr
                                  ? error_->detail
                                  : uv_strerror(error_->uvCode);
    if (error_->win32Error != 0) {
      description +=
          " (Windows error " + std::to_string(error_->win32Error) + ")";
    }
    auto error =
        Napi::Error::New(env, code + ": " + description + ", " +
                                  error_->syscall + " '" + path_ + "'");
    error.Set("code", code);
    error.Set("errno", Napi::Number::New(env, error_->uvCode));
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
  const std::function<bool(const std::wstring &)> operation_;
  Napi::Promise::Deferred deferred_;
  bool matched_ = false;
  std::optional<SystemError> error_;
};

// Queues `operation` on the path in info[0]. src/owner_only.ts has checked
// and resolved it.
Napi::Value Queue(const Napi::CallbackInfo &info,
                  std::function<bool(const std::wstring &)> operation) {
  auto *worker = new OwnerOnlyWorker(
      info.Env(), info[0].As<Napi::String>().Utf8Value(), std::move(operation));
  const Napi::Promise promise = worker->Promise();
  worker->Queue();
  return promise;
}

} // anonymous namespace

Napi::Value CreateOwnerOnlyFile(const Napi::CallbackInfo &info) {
  return Queue(info, [parent = info[1].As<Napi::String>().Utf8Value()](
                         const std::wstring &path) {
    return CreateFileOwnerOnly(path, SecurityUtils::SafeStringToWide(parent));
  });
}

Napi::Value CreateOwnerOnlyDirectory(const Napi::CallbackInfo &info) {
  return Queue(info, [parent = info[1].As<Napi::String>().Utf8Value()](
                         const std::wstring &path) {
    return CreateDirectoryOwnerOnly(path,
                                    SecurityUtils::SafeStringToWide(parent));
  });
}

Napi::Value SetOwnerOnly(const Napi::CallbackInfo &info) {
  return Queue(info, SetOwnerOnlyAcl);
}

} // namespace FSMeta
