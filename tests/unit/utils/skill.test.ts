import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import {
  bundleFromDirectory,
  hashDirectory,
  parseSkillFrontmatter,
  resolveSkillDirectory,
  zipDirectory,
} from "../../../src/utils/skill";
import { AgentSkill } from "../../../src/client/types";

function readZip(buf: Buffer): Record<string, string> {
  const entries: Record<string, string> = {};
  let offset = 0;
  while (buf.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = buf.readUInt32LE(offset + 18);
    const nameLength = buf.readUInt16LE(offset + 26);
    const extraLength = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLength).toString("utf-8");
    const start = offset + 30 + nameLength + extraLength;
    entries[name] = zlib.inflateRawSync(buf.subarray(start, start + compressedSize)).toString("utf-8");
    offset = start + compressedSize;
  }
  expect(buf.readUInt32LE(buf.length - 22)).toBe(0x06054b50);
  expect(buf.readUInt16LE(buf.length - 12)).toBe(Object.keys(entries).length);
  return entries;
}

describe("skill directory helpers", () => {
  let tmp: string;
  let skillDir: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vlmrun-skill-"));
    skillDir = path.join(tmp, "my-skill");
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: 'receipt-reader'\ndescription: \"Reads receipts\"\n---\nBody\n"
    );
    fs.writeFileSync(path.join(skillDir, "scripts", "run.py"), "print('hi')\n");
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("parses SKILL.md frontmatter", () => {
    expect(parseSkillFrontmatter(path.join(skillDir, "SKILL.md"))).toEqual({
      name: "receipt-reader",
      description: "Reads receipts",
    });
  });

  it("parses YAML comments and block descriptions", () => {
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: invoice-parser # accounts payable\ndescription: >-\n  Extracts invoice\n  fields\n---\n"
    );
    expect(parseSkillFrontmatter(path.join(skillDir, "SKILL.md"))).toEqual({
      name: "invoice-parser",
      description: "Extracts invoice fields",
    });
  });

  it("keeps numeric and date-like names as written", () => {
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: 001\ndescription: 2026-12-05\n---\n"
    );
    expect(parseSkillFrontmatter(path.join(skillDir, "SKILL.md"))).toEqual({
      name: "001",
      description: "2026-12-05",
    });
  });

  it("treats YAML nulls as absent", () => {
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: null\ndescription: ~\n---\n");
    expect(parseSkillFrontmatter(path.join(skillDir, "SKILL.md"))).toEqual({});
    expect(resolveSkillDirectory(skillDir).name).toBe("my-skill");
  });

  it("resolves merge keys and tolerates explicit tags", () => {
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\ndefaults: &d\n  description: Reads receipts\n<<: *d\nname: receipt-reader\nmetadata: {redact: !!bool true}\n---\n"
    );
    expect(parseSkillFrontmatter(path.join(skillDir, "SKILL.md"))).toEqual({
      name: "receipt-reader",
      description: "Reads receipts",
    });
  });

  it("includes symlinked files in the archive", () => {
    const shared = path.join(tmp, "shared.md");
    fs.renameSync(path.join(skillDir, "SKILL.md"), shared);
    fs.symlinkSync(shared, path.join(skillDir, "SKILL.md"));
    expect(Object.keys(readZip(zipDirectory(skillDir)))).toContain("SKILL.md");
  });

  it("returns nothing for a SKILL.md without frontmatter", () => {
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# No frontmatter\n");
    expect(parseSkillFrontmatter(path.join(skillDir, "SKILL.md"))).toEqual({});
  });

  it("resolves the name from overrides, then frontmatter, then the directory", () => {
    expect(resolveSkillDirectory(skillDir, { name: "override" }).name).toBe("override");
    expect(resolveSkillDirectory(skillDir).name).toBe("receipt-reader");
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# No frontmatter\n");
    expect(resolveSkillDirectory(skillDir).name).toBe("my-skill");
  });

  it("zips every file with relative POSIX paths", () => {
    const entries = readZip(zipDirectory(skillDir));
    expect(Object.keys(entries)).toEqual(["SKILL.md", "scripts/run.py"]);
    expect(entries["scripts/run.py"]).toBe("print('hi')\n");
  });

  it("produces a deterministic base64 bundle", () => {
    const bundle = bundleFromDirectory(skillDir);
    expect(bundle).toBe(bundleFromDirectory(skillDir));
    expect(Buffer.from(bundle, "base64").equals(zipDirectory(skillDir))).toBe(true);
  });

  it("hashes paths and contents stably", () => {
    const before = hashDirectory(skillDir);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDirectory(skillDir)).toBe(before);
    fs.writeFileSync(path.join(skillDir, "scripts", "run.py"), "print('bye')\n");
    expect(hashDirectory(skillDir)).not.toBe(before);
  });

  it("builds an inline AgentSkill from a directory", () => {
    const skill = AgentSkill.fromDirectory(skillDir, { description: "Custom" });
    expect(skill.toJSON()).toEqual({
      type: "inline",
      name: "receipt-reader",
      description: "Custom",
      source: {
        type: "base64",
        media_type: "application/zip",
        data: bundleFromDirectory(skillDir),
      },
    });
  });

  it("throws when SKILL.md is missing", () => {
    fs.rmSync(path.join(skillDir, "SKILL.md"));
    expect(() => AgentSkill.fromDirectory(skillDir)).toThrow("SKILL.md not found");
  });
});
