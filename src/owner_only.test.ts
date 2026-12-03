// src/owner_only.test.ts

import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { types } from "node:util";
import {
  createOwnerOnlyDirectory,
  createOwnerOnlyFile,
  setOwnerOnly,
} from "./index";
import { notImplemented, qualifiedPath } from "./owner_only";
import { isLinux, isMacOS, isWindows } from "./platform";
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

// The everyone group's fixed UUID, which ls prints in its place when it
// cannot look the group's name up (as in a sandbox without Open Directory).
const EveryoneUuid = "ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C";

/**
 * The extended ACL entries of `path` as `ls -lde` prints them, so the check
 * does not depend on the code under test. `-d` lists a directory itself.
 */
function readMacAcl(path: string): string[] {
  return execFileSync("/bin/ls", ["-lde", path], { encoding: "utf8" })
    .split("\n")
    .slice(1)
    .filter((line) => line.trim() !== "")
    .map((line) =>
      line.replace(/^\s*\d+: /, "").replace(EveryoneUuid, "group:everyone"),
    );
}

function addMacAcl(entry: string, path: string): void {
  execFileSync("/bin/chmod", ["+a", entry, path]);
}

async function modeOf(path: string): Promise<number> {
  return (await fs.lstat(path)).mode & 0o7777;
}

// An entry like the one that survived chmod 0600 in PhotoStructure: the
// parent passes it to every file and directory created inside it.
const InheritableEntry = "everyone allow read,file_inherit,directory_inherit";
const InheritedEntry = "group:everyone inherited allow read";

// os.tmpdir() is on the internal APFS volume. Set FS_METADATA_TEST_ACL_DIR
// to an existing directory on another volume that keeps ACLs and honors
// ownership, such as HFS+ (a disk image attached with
// `hdiutil attach -owners on`), to also run these there.
const aclDir = process.env["FS_METADATA_TEST_ACL_DIR"];
const macVolumes = [tmpdir(), ...(aclDir == null ? [] : [aclDir])];

// describe.each rejects an empty table, so other platforms skip the block.
(isMacOS ? describe : describe.skip).each(macVolumes)(
  "owner-only permissions (macOS, under %s)",
  (base) => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(join(base, "owner-only-"));
      addMacAcl(InheritableEntry, tempDir);
    });

    afterEach(async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    async function expectOwnerOnly(path: string, directory: boolean) {
      expect((await fs.lstat(path)).uid).toBe(process.getuid!());
      expect(await modeOf(path)).toBe(directory ? 0o700 : 0o600);
      expect(readMacAcl(path)).toEqual([]);
    }

    it("the fixture passes an ACL entry to a 0600 file, which chmod alone leaves", async () => {
      const file = join(tempDir, "plain.txt");
      await fs.writeFile(file, "x", { mode: 0o600 });
      await fs.chmod(file, 0o600);
      expect(await modeOf(file)).toBe(0o600);
      expect(readMacAcl(file)).toEqual([InheritedEntry]);
    });

    describe("createOwnerOnlyFile()", () => {
      it("creates an empty 0600 file without the parent's ACL entry", async () => {
        const file = join(tempDir, "settings.toml");
        await createOwnerOnlyFile(file);
        expect((await fs.stat(file)).size).toBe(0);
        await expectOwnerOnly(file, false);
      });

      it("keeps the file owner-only when the caller then writes to it", async () => {
        const file = join(tempDir, "settings.toml");
        await createOwnerOnlyFile(file);
        await fs.writeFile(file, "hunter2");
        expect(await fs.readFile(file, "utf8")).toBe("hunter2");
        await expectOwnerOnly(file, false);
      });

      it("sets 0600 whatever the umask", async () => {
        const file = join(tempDir, "settings.toml");
        const previous = process.umask(0o777);
        try {
          await createOwnerOnlyFile(file);
        } finally {
          process.umask(previous);
        }
        await expectOwnerOnly(file, false);
      });

      it("resolves .. after a symlink as the kernel does", async () => {
        // node:fs, which the caller then writes with, resolves lib/.. to
        // data/, not to tempDir.
        await fs.mkdir(join(tempDir, "data", "library"), { recursive: true });
        await fs.symlink(
          join(tempDir, "data", "library"),
          join(tempDir, "lib"),
        );
        const file = `${tempDir}/lib/../settings.toml`;
        await createOwnerOnlyFile(file);
        await fs.writeFile(file, "secret");
        await expectOwnerOnly(join(tempDir, "data", "settings.toml"), false);
        await expect(
          fs.access(join(tempDir, "settings.toml")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("rejects with EEXIST and leaves an existing file alone", async () => {
        const file = join(tempDir, "existing.txt");
        await fs.writeFile(file, "keep me", { mode: 0o644 });
        await expect(createOwnerOnlyFile(file)).rejects.toMatchObject({
          code: "EEXIST",
          errno: -constants.errno.EEXIST,
          path: file,
        });
        expect(await fs.readFile(file, "utf8")).toBe("keep me");
        expect(readMacAcl(file)).toEqual([InheritedEntry]);
      });

      it("rejects with EEXIST on an existing directory", async () => {
        const dir = join(tempDir, "dir");
        await fs.mkdir(dir);
        await expect(createOwnerOnlyFile(dir)).rejects.toMatchObject({
          code: "EEXIST",
          path: dir,
        });
      });

      it("rejects with EEXIST on a dangling symlink instead of creating its target", async () => {
        const target = join(tempDir, "target.txt");
        const link = join(tempDir, "link.txt");
        await fs.symlink(target, link);
        await expect(createOwnerOnlyFile(link)).rejects.toMatchObject({
          code: "EEXIST",
          path: link,
        });
        await expect(fs.access(target)).rejects.toMatchObject({
          code: "ENOENT",
        });
      });

      it("rejects with ENOENT when the parent directory is missing", async () => {
        const file = join(tempDir, "missing", "settings.toml");
        await expect(createOwnerOnlyFile(file)).rejects.toMatchObject({
          code: "ENOENT",
          path: file,
        });
      });
    });

    describe("createOwnerOnlyDirectory()", () => {
      it("creates a 0700 directory without the parent's ACL entry, so its entries inherit none", async () => {
        const dir = join(tempDir, "archive");
        await createOwnerOnlyDirectory(dir);
        await expectOwnerOnly(dir, true);

        const child = join(dir, "child.txt");
        await fs.writeFile(child, "x");
        expect(readMacAcl(child)).toEqual([]);
      });

      it("sets 0700 whatever the umask", async () => {
        const dir = join(tempDir, "archive");
        const previous = process.umask(0o777);
        try {
          await createOwnerOnlyDirectory(dir);
        } finally {
          process.umask(previous);
        }
        await expectOwnerOnly(dir, true);
      });

      it("rejects with EEXIST when the directory exists", async () => {
        const dir = join(tempDir, "archive");
        await fs.mkdir(dir);
        await expect(createOwnerOnlyDirectory(dir)).rejects.toMatchObject({
          code: "EEXIST",
          path: dir,
        });
        expect(readMacAcl(dir)).toEqual([
          "group:everyone inherited allow list,file_inherit,directory_inherit",
        ]);
      });

      it("rejects with EEXIST on a dangling symlink named with a trailing separator", async () => {
        // macOS mkdir follows a final symlink when the name ends in "/".
        const target = join(tempDir, "target");
        const link = join(tempDir, "link");
        await fs.symlink(target, link);
        await expect(
          createOwnerOnlyDirectory(link + "/"),
        ).rejects.toMatchObject({ code: "EEXIST", path: link });
        await expect(fs.access(target)).rejects.toMatchObject({
          code: "ENOENT",
        });
      });

      it("rejects with ENOENT when the parent directory is missing", async () => {
        const dir = join(tempDir, "missing", "archive");
        await expect(createOwnerOnlyDirectory(dir)).rejects.toMatchObject({
          code: "ENOENT",
          path: dir,
        });
      });

      it("creates a directory named with a trailing separator", async () => {
        const dir = join(tempDir, "archive");
        await createOwnerOnlyDirectory(dir + "/");
        await expectOwnerOnly(dir, true);
      });
    });

    describe("setOwnerOnly()", () => {
      it("restricts an existing file and removes its inherited ACL entry", async () => {
        const file = join(tempDir, "settings.toml");
        await fs.writeFile(file, "data", { mode: 0o644 });
        expect(readMacAcl(file)).toEqual([InheritedEntry]);
        await setOwnerOnly(file);
        await expectOwnerOnly(file, false);
        expect(await fs.readFile(file, "utf8")).toBe("data");
      });

      it("removes explicit allow and deny entries", async () => {
        const file = join(tempDir, "settings.toml");
        await fs.writeFile(file, "data");
        addMacAcl("everyone allow write", file);
        addMacAcl("everyone deny delete", file);
        expect(readMacAcl(file)).toHaveLength(3);
        await setOwnerOnly(file);
        await expectOwnerOnly(file, false);
      });

      it("sets exactly 0600, clearing the setuid bit", async () => {
        const file = join(tempDir, "tool");
        await fs.writeFile(file, "x");
        await fs.chmod(file, 0o4755);
        await setOwnerOnly(file);
        await expectOwnerOnly(file, false);
      });

      it("restricts an existing directory to 0700 without ACL entries", async () => {
        const dir = join(tempDir, "archive");
        await fs.mkdir(dir, { mode: 0o755 });
        expect(readMacAcl(dir)).toHaveLength(1);
        await setOwnerOnly(dir);
        await expectOwnerOnly(dir, true);
      });

      it("resolves .. after a symlink as the kernel does", async () => {
        await fs.mkdir(join(tempDir, "data", "library"), { recursive: true });
        await fs.symlink(
          join(tempDir, "data", "library"),
          join(tempDir, "lib"),
        );
        const decoy = join(tempDir, "settings.toml");
        await fs.writeFile(decoy, "x", { mode: 0o644 });
        const file = `${tempDir}/lib/../settings.toml`;
        await fs.writeFile(file, "secret", { mode: 0o644 });
        await setOwnerOnly(file);
        await expectOwnerOnly(join(tempDir, "data", "settings.toml"), false);
        expect(await modeOf(decoy)).toBe(0o644);
      });

      it("is idempotent", async () => {
        const file = join(tempDir, "settings.toml");
        await createOwnerOnlyFile(file);
        await setOwnerOnly(file);
        await setOwnerOnly(file);
        await expectOwnerOnly(file, false);
      });

      it("rejects with ENOENT for a missing path", async () => {
        const file = join(tempDir, "missing.txt");
        await expect(setOwnerOnly(file)).rejects.toMatchObject({
          code: "ENOENT",
          path: file,
        });
      });

      it("rejects with EACCES for a file the user cannot read", async () => {
        const file = join(tempDir, "settings.toml");
        await fs.writeFile(file, "x");
        await fs.chmod(file, 0o200);
        // Remove the inherited entry, which grants read.
        execFileSync("/bin/chmod", ["-N", file]);
        await expect(setOwnerOnly(file)).rejects.toMatchObject({
          code: "EACCES",
          syscall: "open",
          path: file,
        });
        expect(await modeOf(file)).toBe(0o200);
      });

      it.each(["file", "directory"])(
        "rejects with ELOOP for a symlink to a %s and leaves its target alone",
        async (kind) => {
          const target = join(tempDir, "target");
          if (kind === "file") {
            await fs.writeFile(target, "x", { mode: 0o644 });
          } else {
            await fs.mkdir(target, { mode: 0o755 });
          }
          const before = [await modeOf(target), readMacAcl(target)];
          const link = join(tempDir, "link");
          await fs.symlink(target, link);
          // A trailing separator would make the open follow the link.
          for (const path of [link, link + "/"]) {
            await expect(setOwnerOnly(path)).rejects.toMatchObject({
              code: "ELOOP",
              path: link,
            });
          }
          expect([await modeOf(target), readMacAcl(target)]).toEqual(before);
        },
      );
    });

    it("rejects errors that carry errno and a message naming the path", async () => {
      const file = join(tempDir, "missing.txt");
      const error = await setOwnerOnly(file).catch((e: unknown) => e);
      expect(types.isNativeError(error)).toBe(true);
      expect(error).toMatchObject({
        code: "ENOENT",
        errno: -constants.errno.ENOENT,
        syscall: expect.any(String),
        path: file,
      });
      expect((error as Error).message).toContain("ENOENT");
      expect((error as Error).message).toContain(file);
    });

    it.each<[string, string, string]>([
      ["an empty path", "", "absolute"],
      ["a whitespace-only path", " \t ", "absolute"],
      ["a relative path", "settings.toml", "absolute"],
      ["a dot-relative path", "./settings.toml", "absolute"],
      ["a path with a NUL", "a\0b", "NUL"],
    ])("rejects %s with a TypeError", async (_name, path, reason) => {
      // Run in tempDir, so a regression in qualifiedPath() can only touch it.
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
  },
);

// Set FS_METADATA_TEST_NO_ACL_DIR to an existing directory on a volume
// without ACLs, such as exFAT or FAT32, to run these. On Windows, exFAT
// accepts every ACL call without an error and reads back owner Everyone with
// a NULL DACL (FAT32 not measured), so the API must refuse such a volume from
// its FILE_PERSISTENT_ACLS flag. On macOS, exFAT reports
// _PC_EXTENDED_SECURITY_NP as 0.
//
// On macOS, set FS_METADATA_TEST_NO_OWNERS_DIR to an existing directory on a
// volume that keeps ACLs but ignores ownership (mounted noowners, Get Info's
// "Ignore ownership on this volume"), such as an external HFS+ drive. Every
// user counts as the owner there, so mode 0600 restricts no one.
const unsupportedVolumes = [
  [
    "without ACLs",
    process.env["FS_METADATA_TEST_NO_ACL_DIR"],
    isWindows || isMacOS,
  ],
  [
    "that ignore ownership",
    process.env["FS_METADATA_TEST_NO_OWNERS_DIR"],
    isMacOS,
  ],
] as const;
describe.each(unsupportedVolumes)(
  "owner-only on volumes %s",
  (_name, unsupportedDir, supported) => {
    if (unsupportedDir == null || !supported) {
      it.skip("needs its environment variable on Windows or macOS", () => {});
      return;
    }
    let scratch: string;

    beforeEach(async () => {
      scratch = await fs.mkdtemp(join(unsupportedDir, "owner-only-"));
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

    it("setOwnerOnly() rejects with ENOTSUP and changes nothing", async () => {
      const file = join(scratch, "plain.txt");
      await fs.writeFile(file, "x");
      const before = await modeOf(file);
      await expect(setOwnerOnly(file)).rejects.toMatchObject({
        code: "ENOTSUP",
        path: file,
      });
      expect(await modeOf(file)).toBe(before);
    });
  },
);

(isLinux ? describe : describe.skip)("owner-only ACLs (Linux)", () => {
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

(isMacOS ? describe : describe.skip)("qualifiedPath() (macOS)", () => {
  // The kernel resolves .. after following a symlink, so collapsing it in
  // the string could name a different file than node:fs reaches. Names made
  // only of spaces or dots are kept too: macOS does not strip them.
  it.each(["/x//y", "/x/../y", "/x/./y", "//x", "/x/ ", "/x/..."])(
    "returns %j unchanged",
    (input) => {
      expect(qualifiedPath(input)).toBe(input);
    },
  );

  // A trailing separator makes the kernel follow a final symlink.
  it.each([
    ["/x/y/", "/x/y"],
    ["/x/y//", "/x/y"],
    ["/x/../", "/x/.."],
    ["/", "/"],
    ["//", "/"],
  ])("removes trailing separators from %j", (input, expected) => {
    expect(qualifiedPath(input)).toBe(expected);
  });

  it.each(["", "  ", "x", "./x", "../x", "~/x", "C:\\x", "/x\0y"])(
    "rejects %j",
    (input) => {
      expect(() => qualifiedPath(input)).toThrow(TypeError);
    },
  );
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
