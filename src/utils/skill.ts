import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import * as zlib from "zlib";
import * as yaml from "js-yaml";

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---/;

// Keep unquoted scalars as written (e.g. `001`, `2026-12-05`) while still
// resolving nulls, merge keys and explicit `!!` tags.
const yamlTypes = (yaml as unknown as { types: Record<string, yaml.Type> }).types;
const FRONTMATTER_SCHEMA = yaml.FAILSAFE_SCHEMA.extend({
  implicit: [yamlTypes.null, yamlTypes.merge],
  explicit: [
    yamlTypes.bool,
    yamlTypes.int,
    yamlTypes.float,
    yamlTypes.timestamp,
    yamlTypes.binary,
    yamlTypes.omap,
    yamlTypes.pairs,
    yamlTypes.set,
  ],
});

/**
 * Extract `name` and `description` from a SKILL.md YAML frontmatter.
 *
 * @param skillMdPath - Path to a SKILL.md file
 * @returns The frontmatter name and description, either of which may be undefined
 */
export function parseSkillFrontmatter(skillMdPath: string): {
  name?: string;
  description?: string;
} {
  const text = fs.readFileSync(skillMdPath, "utf-8");
  const match = FRONTMATTER_RE.exec(text);
  const result: { name?: string; description?: string } = {};
  if (!match) return result;
  let data: unknown;
  try {
    data = yaml.load(match[1], { schema: FRONTMATTER_SCHEMA });
  } catch {
    return result;
  }
  if (!data || typeof data !== "object") return result;
  const { name, description } = data as Record<string, unknown>;
  if (typeof name === "string") result.name = name.trim();
  if (typeof description === "string") result.description = description.trim();
  return result;
}

/**
 * List every file under a directory, recursively, as sorted POSIX paths
 * relative to the directory.
 */
function listFiles(directory: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const isFile =
        entry.isFile() ||
        (entry.isSymbolicLink() &&
          fs.statSync(full, { throwIfNoEntry: false })?.isFile());
      if (entry.isDirectory()) walk(full);
      else if (isFile) files.push(path.relative(directory, full).split(path.sep).join("/"));
    }
  };
  walk(directory);
  return files.sort();
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Zip every file under a directory (deflate), with paths relative to it.
 *
 * @param directory - Directory to archive
 * @returns The zip archive bytes
 */
export function zipDirectory(directory: string): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  // 1980-01-01 00:00 in DOS time, so archives of identical files are identical.
  const dosTime = 0;
  const dosDate = (0 << 9) | (1 << 5) | 1;

  for (const rel of listFiles(directory)) {
    const data = fs.readFileSync(path.join(directory, rel));
    const compressed = zlib.deflateRawSync(data);
    const name = Buffer.from(rel, "utf-8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + compressed.length;
  }

  const centralDir = Buffer.concat(centrals);
  const entries = centrals.length / 2;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries, 8);
  end.writeUInt16LE(entries, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, end]);
}

/**
 * Zip a skill directory into a base64-encoded bundle, ready to pass as
 * `InlineSkillSource.data`.
 *
 * @param directory - Path to a skill folder
 * @returns Base64-encoded zip bundle
 */
export function bundleFromDirectory(directory: string): string {
  return zipDirectory(directory).toString("base64");
}

/**
 * Compute a stable SHA-256 hex digest over all file paths and contents in a directory.
 *
 * @param directory - Directory to hash
 * @returns Hex digest
 */
export function hashDirectory(directory: string): string {
  const hash = crypto.createHash("sha256");
  for (const rel of listFiles(directory)) {
    hash.update(rel);
    hash.update(fs.readFileSync(path.join(directory, rel)));
  }
  return hash.digest("hex");
}

/**
 * Resolve the name and description of a skill directory, throwing if it has no SKILL.md.
 *
 * @param directory - Path to a skill folder
 * @param overrides - Explicit name / description, which win over the frontmatter
 * @returns The resolved name (frontmatter, then directory name) and description
 */
export function resolveSkillDirectory(
  directory: string,
  overrides: { name?: string; description?: string } = {}
): { name: string; description?: string } {
  const skillMd = path.join(directory, "SKILL.md");
  if (!fs.existsSync(skillMd)) {
    throw new Error(`SKILL.md not found in ${directory}`);
  }
  const frontmatter = parseSkillFrontmatter(skillMd);
  return {
    name: overrides.name || frontmatter.name || path.basename(path.resolve(directory)),
    description: overrides.description || frontmatter.description,
  };
}
