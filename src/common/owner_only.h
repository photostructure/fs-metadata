// src/common/owner_only.h
#pragma once
#include <napi.h>

namespace FSMeta {

// Owner-only permissions on Windows (windows/owner_only.cpp) and macOS
// (darwin/owner_only.cpp). Each returns a promise of whether the permissions
// read back matched. src/owner_only.ts checks the paths.
Napi::Value CreateOwnerOnlyFile(const Napi::CallbackInfo &info);
Napi::Value CreateOwnerOnlyDirectory(const Napi::CallbackInfo &info);
Napi::Value SetOwnerOnly(const Napi::CallbackInfo &info);

} // namespace FSMeta
