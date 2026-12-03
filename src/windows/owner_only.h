// src/windows/owner_only.h
#pragma once
#include <napi.h>

namespace FSMeta {

// Owner-only ACLs: owner = the process token's user, protected DACL with one
// Allow entry for that user, Full Control (OI|CI on directories). Each
// returns a promise of whether the ACL read back matched. See owner_only.cpp
// and src/owner_only.ts.
Napi::Value CreateOwnerOnlyFile(const Napi::CallbackInfo &info);
Napi::Value CreateOwnerOnlyDirectory(const Napi::CallbackInfo &info);
Napi::Value SetOwnerOnly(const Napi::CallbackInfo &info);

} // namespace FSMeta
