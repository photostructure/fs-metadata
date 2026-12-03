// src/owner_only.test.ts

import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { types } from "node:util";
import {
  createOwnerOnlyDirectory,
  createOwnerOnlyFile,
  setOwnerOnly,
} from "./index";
import { notImplemented, qualifiedPath } from "./owner_only";
import { isWindows } from "./platform";
import { tmpDirNotHidden } from "./test-utils/platform";

/**
 * Runs `command` in Windows PowerShell 5.1 with `env` added to the
 * environment, so values never become PowerShell source text.
 */
function windowsPowerShell(command: string, env: Record<string, string>) {
  return execFileSync(
    system32("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, ...env } },
  ).trim();
}

/**
 * Reads the owner and DACL of `path` with Windows PowerShell's Get-Acl, so the
 * check does not depend on the code under test. Module autoloading is off and
 * 5.1's own Security module is imported by path, so no module search runs.
 * Autoloading searches PSModulePath: under pwsh 7 (GitHub Actions' Windows
 * shell) that finds pwsh 7's Security module, which 5.1 cannot load; without
 * PSModulePath, each call took about 22 s on the windows-11-arm runners,
 * likely because the search reads every module manifest when the module
 * analysis cache is cold (2.3 s on swift with a fresh cache file).
 */
function readAcl(path: string): {
  owner: string;
  daclFlags: string;
  aces: string[];
} {
  const sddl = windowsPowerShell(
    "$PSModuleAutoloadingPreference = 'None'; " +
      'Import-Module -Name "$PSHOME\\Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1"; ' +
      "(Get-Acl -LiteralPath $env:FSM_ACL_PATH).GetSecurityDescriptorSddlForm('Owner, Access')",
    { FSM_ACL_PATH: path },
  );
  // "O:<owner>D:<flags>(<ace>)(<ace>)...". Owners are SIDs or two-letter
  // aliases, neither of which contains "D:".
  const dacl = sddl.indexOf("D:");
  if (!sddl.startsWith("O:") || dacl < 0) {
    throw new Error("Unexpected SDDL: " + sddl);
  }
  const rest = sddl.slice(dacl + 2);
  const firstAce = rest.indexOf("(");
  return {
    owner: sddl.slice(2, dacl),
    daclFlags: firstAce < 0 ? rest : rest.slice(0, firstAce),
    aces: firstAce < 0 ? [] : rest.slice(firstAce + 1, -1).split(")("),
  };
}

/**
 * How SDDL spells `sid`: a two-letter alias for some well-known accounts,
 * such as "LA" for this machine's built-in Administrator (RID 500, the user
 * on GitHub's Windows runners), and the SID itself otherwise.
 */
function sddlSpelling(sid: string): string {
  return windowsPowerShell(
    "[System.Security.AccessControl.RawSecurityDescriptor]::new('O:' + $env:FSM_SID).GetSddlForm('Owner')",
    { FSM_SID: sid },
  ).replace(/^O:/, "");
}

/** Pinned System32 tools: Git for Windows puts a POSIX `whoami` on PATH. */
function system32(...segments: string[]): string {
  return join(
    process.env["SystemRoot"] ?? "C:\\Windows",
    "System32",
    ...segments,
  );
}

function currentUserSid(): string {
  const out = execFileSync(
    system32("whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    {
      encoding: "utf8",
      windowsHide: true,
    },
  );
  const sid = /"(S-1-[\d-]+)"/.exec(out)?.[1];
  if (sid == null) throw new Error("Cannot read user SID from: " + out);
  return sid;
}

const describeWindows = isWindows ? describe : describe.skip;
const describeNotWindows = isWindows ? describe.skip : describe;

describeWindows("owner-only ACLs (Windows)", () => {
  let tempDir: string;
  let sid: string;
  /** `sid` as Get-Acl's SDDL spells it. */
  let sddlSid: string;

  beforeAll(() => {
    sid = currentUserSid();
    sddlSid = sddlSpelling(sid);
  });

  beforeEach(async () => {
    await fs.mkdir(tmpDirNotHidden(), { recursive: true });
    tempDir = await fs.mkdtemp(join(tmpDirNotHidden(), "owner-only-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  });

  function expectOwnerOnly(path: string, directory: boolean) {
    const acl = readAcl(path);
    expect(acl.owner).toBe(sddlSid);
    // "P" (protected) is required. SetNamedSecurityInfoW also sets "AI"
    // (auto-inherited), which grants nothing.
    expect(acl.daclFlags).toMatch(/^PA?I?$/);
    expect(acl.aces).toEqual([`A;${directory ? "OICI" : ""};FA;;;${sddlSid}`]);
  }

  describe("createOwnerOnlyFile()", () => {
    it("creates an empty file that only the current user can open", async () => {
      const file = join(tempDir, "secret.txt");
      await createOwnerOnlyFile(file);
      expect((await fs.stat(file)).size).toBe(0);
      expectOwnerOnly(file, false);
    });

    it("keeps the owner-only ACL when the caller then writes to it", async () => {
      const file = join(tempDir, "secret.txt");
      await createOwnerOnlyFile(file);
      await fs.writeFile(file, "hunter2", { flush: true });
      expect(await fs.readFile(file, "utf8")).toBe("hunter2");
      expectOwnerOnly(file, false);
    });

    it("rejects with EEXIST and leaves an existing file alone", async () => {
      const file = join(tempDir, "existing.txt");
      await fs.writeFile(file, "keep me");
      const before = readAcl(file);
      await expect(createOwnerOnlyFile(file)).rejects.toMatchObject({
        code: "EEXIST",
        syscall: "CreateFileW",
        path: file,
      });
      expect(await fs.readFile(file, "utf8")).toBe("keep me");
      expect(readAcl(file)).toEqual(before);
    });

    it("rejects with ENOENT when the parent directory is missing", async () => {
      const file = join(tempDir, "missing", "secret.txt");
      await expect(createOwnerOnlyFile(file)).rejects.toMatchObject({
        code: "ENOENT",
        path: file,
      });
    });

    it("rejects with EPERM on an existing directory or junction and changes nothing", async () => {
      // CreateFileW reports ERROR_ACCESS_DENIED, not ERROR_FILE_EXISTS, when
      // a directory is in the way.
      const target = join(tempDir, "target");
      await fs.mkdir(target);
      const before = readAcl(target);
      const link = join(tempDir, "link");
      await fs.symlink(target, link, "junction");
      for (const path of [target, link]) {
        await expect(createOwnerOnlyFile(path)).rejects.toMatchObject({
          code: "EPERM",
          syscall: "CreateFileW",
        });
      }
      expect(readAcl(target)).toEqual(before);
      expect(await fs.readdir(target)).toEqual([]);
    });

    it("rejects with EEXIST on a dangling file symlink instead of creating its target", async () => {
      // Needs the symlink privilege: Developer Mode or an elevated process
      // (GitHub's Windows runners are elevated).
      const target = join(tempDir, "target.txt");
      const link = join(tempDir, "link.txt");
      await fs.symlink(target, link, "file");
      await expect(createOwnerOnlyFile(link)).rejects.toMatchObject({
        code: "EEXIST",
        syscall: "CreateFileW",
      });
      await expect(fs.access(target)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("rejects with ERR_OWNER_ONLY_VERIFY when the read-back ACL is not owner-only", async () => {
      // A new alternate data stream keeps its file's ACL and ignores the
      // descriptor passed to CreateFileW, so only the read-back catches it.
      const file = join(tempDir, "existing.txt");
      await fs.writeFile(file, "x");
      const stream = file + ":s";
      const error = await createOwnerOnlyFile(stream).catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: "ERR_OWNER_ONLY_VERIFY",
        syscall: "GetSecurityInfo",
        path: stream,
      });
      // Not a system error, so no errno, like Node.js's own ERR_* errors.
      expect(error).not.toHaveProperty("errno");
    });
  });

  describe("createOwnerOnlyDirectory()", () => {
    it("creates a directory whose entries inherit only the owner entry", async () => {
      const dir = join(tempDir, "auth");
      await createOwnerOnlyDirectory(dir);
      expectOwnerOnly(dir, true);

      const child = join(dir, "child.txt");
      await fs.writeFile(child, "x");
      const acl = readAcl(child);
      expect(acl.aces).toEqual([`A;ID;FA;;;${sddlSid}`]);
    });

    it("rejects with EEXIST when the directory exists", async () => {
      const dir = join(tempDir, "auth");
      await fs.mkdir(dir);
      await expect(createOwnerOnlyDirectory(dir)).rejects.toMatchObject({
        code: "EEXIST",
        syscall: "CreateDirectoryW",
        path: dir,
      });
    });

    it("rejects with ENOENT when the parent directory is missing", async () => {
      const dir = join(tempDir, "missing", "auth");
      await expect(createOwnerOnlyDirectory(dir)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("creates a directory named with a trailing separator", async () => {
      const dir = join(tempDir, "auth");
      await createOwnerOnlyDirectory(dir + "\\");
      expectOwnerOnly(dir, true);
    });
  });

  describe("setOwnerOnly()", () => {
    it("restricts an existing file", async () => {
      const file = join(tempDir, "auth.db");
      await fs.writeFile(file, "data");
      expect(readAcl(file).aces).not.toEqual([`A;;FA;;;${sddlSid}`]);
      await setOwnerOnly(file);
      expectOwnerOnly(file, false);
      expect(await fs.readFile(file, "utf8")).toBe("data");
    });

    it("restricts an existing directory and replaces its children's inherited entries", async () => {
      const dir = join(tempDir, "auth");
      await fs.mkdir(dir);
      const child = join(dir, "child.txt");
      await fs.writeFile(child, "x");
      expect(readAcl(child).aces.length).toBeGreaterThan(1);

      await setOwnerOnly(dir);
      expectOwnerOnly(dir, true);
      expect(readAcl(child).aces).toEqual([`A;ID;FA;;;${sddlSid}`]);
    });

    it("works where the user owns the file but lacks WRITE_OWNER", async () => {
      // Grant the user Modify (no WRITE_DAC or WRITE_OWNER) as the only
      // entry, as C:\tmp's inherited "Authenticated Users: Modify" does.
      // Setting the owner would be denied; the owner is already the user, so
      // only the DACL changes (owners always hold WRITE_DAC). The file is
      // created owner-only so the user owns it even when elevated, where
      // Windows Server makes Administrators the default owner.
      const file = join(tempDir, "modify-only.txt");
      await createOwnerOnlyFile(file);
      execFileSync(
        system32("icacls.exe"),
        [file, "/inheritance:r", "/grant:r", `*${sid}:(M)`],
        { windowsHide: true },
      );
      expect(readAcl(file).aces).toEqual([`A;;0x1301bf;;;${sddlSid}`]);
      await setOwnerOnly(file);
      expectOwnerOnly(file, false);
    });

    it("is idempotent", async () => {
      const file = join(tempDir, "auth.db");
      await createOwnerOnlyFile(file);
      await setOwnerOnly(file);
      await setOwnerOnly(file);
      expectOwnerOnly(file, false);
    });

    it("rejects with ENOENT for a missing path", async () => {
      const file = join(tempDir, "missing.txt");
      await expect(setOwnerOnly(file)).rejects.toMatchObject({
        code: "ENOENT",
        path: file,
      });
    });

    it("rejects with ELOOP for a junction and leaves its target alone", async () => {
      const target = join(tempDir, "target");
      await fs.mkdir(target);
      const before = readAcl(target);
      const link = join(tempDir, "link");
      await fs.symlink(target, link, "junction");
      await expect(setOwnerOnly(link)).rejects.toMatchObject({
        code: "ELOOP",
        path: link,
      });
      expect(readAcl(target)).toEqual(before);
    });
  });

  describe("long and UNC paths", () => {
    it("handles \\\\?\\ paths longer than MAX_PATH", async () => {
      const deep = join(tempDir, "a".repeat(150), "b".repeat(150));
      await fs.mkdir(deep, { recursive: true });
      const prefixed = "\\\\?\\" + deep;
      expect(prefixed.length).toBeGreaterThan(260);

      const dir = prefixed + "\\auth";
      await createOwnerOnlyDirectory(dir);
      expectOwnerOnly(dir, true);

      const file = prefixed + "\\secret.txt";
      await createOwnerOnlyFile(file);
      expectOwnerOnly(file, false);

      const plain = prefixed + "\\plain.txt";
      await fs.writeFile(plain, "x");
      await setOwnerOnly(plain);
      expectOwnerOnly(plain, false);
    });

    it("handles \\\\localhost\\<drive>$ UNC paths", async () => {
      const drive = tempDir[0]!.toLowerCase();
      const unc = `\\\\localhost\\${drive}$${tempDir.slice(2)}`;
      // The administrative share is part of the test fixture: a failure here
      // means this machine does not expose it, not that the API is wrong.
      await fs.access(unc);

      const dir = join(unc, "auth");
      await createOwnerOnlyDirectory(dir);
      expectOwnerOnly(dir, true);

      const file = join(unc, "secret.txt");
      await createOwnerOnlyFile(file);
      expectOwnerOnly(file, false);

      const plain = join(unc, "plain.txt");
      await fs.writeFile(plain, "x");
      await setOwnerOnly(plain);
      expectOwnerOnly(plain, false);
    });
  });

  // Set FS_METADATA_TEST_NO_ACL_DIR to an existing directory on a volume
  // without ACLs, such as exFAT or FAT32, to run these. exFAT accepts every
  // ACL call without an error and reads back owner Everyone with a NULL DACL
  // (FAT32 not measured), so the API must refuse such a volume from its
  // FILE_PERSISTENT_ACLS flag.
  const noAclDir = process.env["FS_METADATA_TEST_NO_ACL_DIR"];
  (noAclDir == null ? describe.skip : describe)("volumes without ACLs", () => {
    let scratch: string;

    beforeEach(async () => {
      scratch = await fs.mkdtemp(join(noAclDir!, "owner-only-"));
    });

    afterEach(async () => {
      await fs.rm(scratch, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    });

    it("createOwnerOnlyFile() rejects with ENOTSUP and creates nothing", async () => {
      const file = join(scratch, "secret.txt");
      await expect(createOwnerOnlyFile(file)).rejects.toMatchObject({
        code: "ENOTSUP",
        path: file,
      });
      expect(await fs.readdir(scratch)).toEqual([]);
    });

    it("createOwnerOnlyDirectory() rejects with ENOTSUP and creates nothing", async () => {
      const dir = join(scratch, "auth");
      await expect(createOwnerOnlyDirectory(dir)).rejects.toMatchObject({
        code: "ENOTSUP",
        path: dir,
      });
      expect(await fs.readdir(scratch)).toEqual([]);
    });

    it("setOwnerOnly() rejects with ENOTSUP", async () => {
      const file = join(scratch, "plain.txt");
      await fs.writeFile(file, "x");
      await expect(setOwnerOnly(file)).rejects.toMatchObject({
        code: "ENOTSUP",
        path: file,
      });
    });
  });

  // Every row resolves inside tempDir (the working directory is tempDir while
  // the row runs), so a regression in qualifiedPath() can only touch it.
  it.each<[string, (dir: string) => string, string]>([
    ["an empty path", () => "", "fully qualified"],
    ["a whitespace-only path", () => " \t ", "fully qualified"],
    ["a relative path", () => "secret.txt", "fully qualified"],
    [
      "a drive-relative path",
      (dir) => `${dir.slice(0, 2)}secret.txt`,
      "fully qualified",
    ],
    [
      "a rooted path without a drive",
      (dir) => `${dir.slice(2)}\\secret.txt`,
      "fully qualified",
    ],
    [
      "a rooted path with a forward slash",
      (dir) => `${dir.slice(2).replaceAll("\\", "/")}/secret.txt`,
      "fully qualified",
    ],
    // Win32 strips trailing spaces and dots from the last component, so
    // these would name tempDir itself.
    ["a last component of spaces", (dir) => join(dir, " "), "spaces or dots"],
    ["a last component of dots", (dir) => join(dir, "..."), "spaces or dots"],
    [
      "a blank component before a separator",
      (dir) => `${join(dir, " ")}\\`,
      "spaces or dots",
    ],
    ["a path with a NUL", (dir) => join(dir, "a\0b"), "NUL"],
  ])("rejects %s with a TypeError", async (_name, pathIn, reason) => {
    const path = pathIn(tempDir);
    const cwd = process.cwd();
    process.chdir(tempDir);
    try {
      for (const fn of [
        createOwnerOnlyFile,
        createOwnerOnlyDirectory,
        setOwnerOnly,
      ]) {
        await expect(fn(path)).rejects.toMatchObject({
          name: "TypeError",
          message: expect.stringContaining(reason),
        });
      }
    } finally {
      process.chdir(cwd);
    }
  });

  it("rejects errors that carry errno and a message naming the path", async () => {
    const file = join(tempDir, "missing.txt");
    const error = await setOwnerOnly(file).catch((e: unknown) => e);
    // The addon's Error comes from outside Jest's VM context, so instanceof
    // Error is false here (and true in a plain Node.js process).
    expect(types.isNativeError(error)).toBe(true);
    expect(error).toMatchObject({
      code: "ENOENT",
      errno: expect.any(Number),
      syscall: expect.any(String),
      path: file,
    });
    expect((error as Error).message).toContain("ENOENT");
    expect((error as Error).message).toContain(file);
    // The Win32 code, for errors libuv maps to UNKNOWN. 2 is
    // ERROR_FILE_NOT_FOUND.
    expect((error as Error).message).toContain("(Windows error 2)");
  });
});

describeNotWindows("owner-only ACLs (macOS and Linux)", () => {
  it.each([
    ["createOwnerOnlyFile", createOwnerOnlyFile],
    ["createOwnerOnlyDirectory", createOwnerOnlyDirectory],
    ["setOwnerOnly", setOwnerOnly],
  ] as const)("%s() rejects with ENOSYS", async (name, fn) => {
    await expect(fn("/tmp/owner-only-unused")).rejects.toMatchObject({
      code: "ENOSYS",
      errno: -constants.errno.ENOSYS,
      syscall: name,
      path: "/tmp/owner-only-unused",
    });
  });
});

describeWindows("qualifiedPath()", () => {
  // Expected values from node -p "require('node:path').win32.resolve('<input>')".
  it.each([
    ["a drive path with forward slashes", "C:/x/y", "C:\\x\\y"],
    ["a drive path with a trailing separator", "C:\\x\\y\\", "C:\\x\\y"],
    ["a drive root", "C:\\", "C:\\"],
    [
      "a UNC path with forward slashes",
      "//server/share/x",
      "\\\\server\\share\\x",
    ],
    ["a UNC path", "\\\\server\\share\\x", "\\\\server\\share\\x"],
    ["a \\\\?\\ path", "\\\\?\\C:\\x\\..\\y", "\\\\?\\C:\\y"],
    [
      "a \\\\?\\UNC path",
      "\\\\?\\UNC\\server\\share\\x\\",
      "\\\\?\\UNC\\server\\share\\x",
    ],
  ])("normalizes %s", (_name, input, expected) => {
    expect(qualifiedPath(input)).toBe(expected);
  });

  // Only qualifiedPath() is called here, so no row touches the disk. A UNC
  // path without a share resolves onto the current drive:
  // node -p "require('node:path').win32.resolve('\\\\server')" is C:\server.
  it.each([
    "",
    "  ",
    "x",
    "C:x",
    "\\x",
    "/x",
    "\\\\\\x",
    "\\\\server",
    "\\\\server\\",
    "//server",
    "C:\\x\\ ",
    "C:\\x\\...",
  ])("rejects %j", (input) => {
    expect(() => qualifiedPath(input)).toThrow(TypeError);
  });
});

describe("notImplemented()", () => {
  it("builds a Node.js-style ENOSYS system error", () => {
    expect(notImplemented("setOwnerOnly", "/tmp/x")).toMatchObject({
      code: "ENOSYS",
      // libuv's errno is the negated platform errno on macOS and Linux.
      errno: -constants.errno.ENOSYS,
      syscall: "setOwnerOnly",
      path: "/tmp/x",
      message: expect.stringContaining("ENOSYS"),
    });
  });
});
