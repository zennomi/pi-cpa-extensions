// Loads every `pi.extensions` entry the way pi does (default export called with the extension API)
// and checks that tools, commands and shortcuts register exactly once, without a live proxy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function stubPi() {
  const registered = { tools: [], commands: [], shortcuts: [], events: [] };
  const api = {
    registerTool: (tool) => registered.tools.push(tool.name),
    registerCommand: (name) => registered.commands.push(name),
    registerShortcut: (key) => registered.shortcuts.push(key),
    on: (event) => registered.events.push(event),
  };
  return { api, registered };
}

test("package manifest lists the web-search, quota and image-gen extensions", () => {
  assert.equal(manifest.name, "pi-cpa-extensions");
  assert.deepEqual(manifest.pi.extensions, [
    "./extensions/web-search/index.ts",
    "./extensions/quota/index.ts",
    "./extensions/image-gen/index.ts",
  ]);
  // The image-gen skill is contributed by its extension (resources_discover), not by a `pi.skills` entry,
  // so it is never discovered twice; it still has to ship in the tarball.
  assert.equal(manifest.pi.skills, undefined);
  assert.ok(manifest.files.includes("skills/"));
});

test("every extension entry point loads and registers its features exactly once", async () => {
  const { api, registered } = stubPi();
  for (const entry of manifest.pi.extensions) {
    const mod = await import(new URL(`../${entry}`, import.meta.url).href);
    assert.equal(typeof mod.default, "function", `${entry} default export`);
    await mod.default(api);
  }
  assert.deepEqual(registered.tools, ["ai_web_search", "image_gen"]);
  assert.deepEqual(registered.commands, ["quota"]);
  assert.deepEqual(registered.shortcuts, ["ctrl+shift+q"]);
  for (const event of ["session_start", "session_shutdown", "model_select", "after_provider_response", "resources_discover"]) {
    assert.equal(registered.events.filter((name) => name === event).length, 1, event);
  }
});
