import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { attempt, regular, safePath, stat } from "./transaction.ts";

export const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export interface Manifest {
  name: string;
  version: string;
  description?: string;
  files: { path: string; sha256: string }[];
}
export interface LockedPack extends Manifest {
  source: string;
  integrity: string;
}
export interface Lock {
  lockVersion: 1;
  packs: LockedPack[];
}
export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export function installPath(path: string) {
  safePath(path);
  if (path.startsWith("skills/")) return path;
  if (
    !/^(?:workflows|gates|profiles|runners|approvals|approval-policies)\/[\w.-]+\.(?:ya?ml|json)$/.test(
      path,
    )
  )
    throw new Error(`Unknown pack target: ${path}`);
  return path.replace(/^approval-policies\//, "approvals/").replace(/\.json$/, ".yaml");
}
export function manifest(raw: unknown): Manifest {
  if (
    !record(raw) ||
    typeof raw.name !== "string" ||
    !/^[\w.-]+$/.test(raw.name) ||
    typeof raw.version !== "string" ||
    !raw.version ||
    (raw.description !== undefined && typeof raw.description !== "string") ||
    !Array.isArray(raw.files) ||
    !raw.files.length
  )
    throw new Error("Invalid pack manifest");
  const seen = new Set<string>();
  const files = raw.files
    .map((file: unknown) => {
      if (
        !record(file) ||
        typeof file.path !== "string" ||
        typeof file.sha256 !== "string" ||
        !/^(?:sha256:)?[a-f0-9]{64}$/.test(file.sha256)
      )
        throw new Error("Invalid pack file pin");
      const path = installPath(file.path),
        key = path.toLowerCase();
      if (seen.has(key)) throw new Error(`Duplicate pack target: ${path}`);
      seen.add(key);
      return { path, sha256: file.sha256.replace(/^sha256:/, "") };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    name: raw.name,
    version: raw.version,
    ...(raw.description === undefined ? {} : { description: raw.description }),
    files,
  };
}
export const integrity = (m: Manifest) => digest(JSON.stringify(manifest(m)));
export function readLock(root: string, required = true): Lock {
  const file = join(root, "factory.lock");
  // An absent lock pins nothing: a caller asking only for pins may look at a workspace root
  // the strict checks would refuse, like one reached through a symlink. With a lock present,
  // the root must be a regular directory, as the pack commands already demand.
  if (!required && !stat(file)) return { lockVersion: 1, packs: [] };
  regular(root);
  regular(file);
  // Only a parse failure means the lock's content is malformed; a read error (EACCES, say)
  // keeps its own message.
  const text = readFileSync(file, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Invalid factory.lock");
  }
  if (!record(raw) || raw.lockVersion !== 1 || !Array.isArray(raw.packs))
    throw new Error("Invalid factory.lock");
  const names = new Set<string>();
  const paths = new Set<string>();
  const packs = raw.packs.map((item: unknown) => {
    const m = manifest(item);
    if (!record(item) || typeof item.source !== "string" || integrity(m) !== item.integrity)
      throw new Error(`Manifest integrity mismatch: ${m.name}`);
    if (
      !Array.isArray(item.files) ||
      item.files.some(
        (pin) => !record(pin) || typeof pin.path !== "string" || installPath(pin.path) !== pin.path,
      )
    )
      throw new Error("Noncanonical path in factory.lock");
    if (names.has(m.name)) throw new Error(`Duplicate locked pack: ${m.name}`);
    names.add(m.name);
    for (const f of m.files) {
      if (paths.has(f.path.toLowerCase())) throw new Error(`Pack ownership collision: ${f.path}`);
      paths.add(f.path.toLowerCase());
    }
    return { ...m, source: item.source, integrity: integrity(m) };
  });
  return { lockVersion: 1, packs };
}
export function readInside(root: string, rel: string): Buffer {
  let path = root;
  regular(root);
  for (const part of safePath(rel).split("/")) {
    path = join(path, part);
    regular(path);
  }
  return readFileSync(path);
}
export function checkPins(root: string, packs: LockedPack[], allowMissing = false) {
  for (const pack of packs)
    for (const f of pack.files) {
      let bytes: Buffer;
      try {
        bytes = readInside(root, f.path);
      } catch (error) {
        // A lock-only addition may pin another pack before its files are installed.
        if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (digest(bytes) !== f.sha256) throw new Error(`Digest mismatch: ${f.path}`);
    }
}
export const verifyPinsIfPresent = (root: string) => checkPins(root, readLock(root, false).packs);

/**
 * The `.factory/`-relative paths a pack pins: the files `factory pack verify` and
 * `factory apply` guard by digest, so no other command may modify them. An absent lock
 * pins nothing; a malformed one throws, before any caller touches a file. A caller
 * matches a file case-insensitively only where the filesystem itself does — otherwise
 * a differently-cased name is another file.
 */
export function pinnedPaths(root: string): Set<string> {
  const pinned = new Set<string>();
  for (const pack of readLock(root, false).packs)
    for (const file of pack.files) pinned.add(file.path);
  return pinned;
}
export const verifyPacks = (repo: string) =>
  attempt(() => {
    const root = join(repo, ".factory"),
      lock = readLock(root);
    checkPins(root, lock.packs);
    return lock;
  });
export const listPacks = (repo: string) =>
  attempt(() => readLock(join(repo, ".factory"), false).packs);
