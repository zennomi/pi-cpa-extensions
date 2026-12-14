// The bundled image-gen skill: valid Agent Skills frontmatter, no Codex CLI leftovers, consistent with the tool.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import imageGen from "../../extensions/image-gen/index.ts";

const skillDir = fileURLToPath(new URL("../../skills/image-gen/", import.meta.url));
const skill = readFileSync(join(skillDir, "SKILL.md"), "utf8");
const files = ["SKILL.md", ...readdirSync(join(skillDir, "references")).map((name) => join("references", name))];

/** Minimal frontmatter parser for flat `key: value` lines (quoted or plain scalars). */
function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, "SKILL.md starts with a frontmatter block");
  const fields = {};
  for (const line of match[1].split("\n")) {
    const pair = /^([a-z-]+):\s*(.*)$/.exec(line);
    assert.ok(pair, `frontmatter line is a flat key/value: ${line}`);
    const raw = pair[2].trim();
    fields[pair[1]] = raw.startsWith('"') ? JSON.parse(raw) : raw;
  }
  return fields;
}

test("frontmatter follows the Agent Skills spec", () => {
  const fields = frontmatter(skill);
  assert.equal(fields.name, "image-gen", "name matches the directory");
  assert.match(fields.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.ok(fields.name.length <= 64);
  assert.ok(fields.description.length > 0 && fields.description.length <= 1024, `description length ${fields.description.length}`);
  assert.match(fields.description, /image_gen/);
  assert.match(fields.license, /^Apache-2\.0/);
  assert.match(readFileSync(join(skillDir, "LICENSE.txt"), "utf8"), /^\s*Apache License\s+Version 2\.0, January 2004/);
});

test("the port keeps attribution and drops the Codex CLI fallback", () => {
  for (const file of files) {
    const text = readFileSync(join(skillDir, file), "utf8");
    assert.match(text, /Adapted from the OpenAI Codex `imagegen`/, `${file} attribution`);
    for (const banned of ["image_gen.py", "OPENAI_API_KEY", "scripts/", "view_image", "CODEX_HOME", "generate-batch", "uv pip"]) {
      assert.equal(text.includes(banned), false, `${file} mentions ${banned}`);
    }
  }
});

test("every referenced file exists", () => {
  for (const [, path] of skill.matchAll(/`(references\/[^`]+)`/g)) {
    assert.ok(existsSync(join(skillDir, path)), path);
  }
});

test("SKILL.md documents every image_gen argument and nothing the tool lacks", () => {
  let tool;
  imageGen({ registerTool: (definition) => (tool = definition), on() {} });
  const params = Object.keys(tool.parameters.properties);
  assert.deepEqual(params.sort(), [
    "num_last_images_to_include",
    "prompt",
    "quality",
    "referenced_image_paths",
    "size",
    "transparent_background",
  ]);
  for (const param of params) assert.ok(skill.includes(`\`${param}\``), `SKILL.md mentions ${param}`);
  for (const absent of ["`output_format`", "`n`", "`mask`"]) assert.equal(skill.includes(`${absent}:`), false, absent);
});
