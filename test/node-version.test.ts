import test from "node:test";
import assert from "node:assert/strict";
import { QUALIFIED_NODE, nodeSupported } from "../src/core/run.js";

test("D8 any Node 24.x release on macOS or Linux may run trials; 24.15.0 remains the qualified version", () => {
  assert.equal(QUALIFIED_NODE, "24.15.0");
  for (const [version, platform] of [["24.15.0", "linux"], ["24.0.0", "darwin"], ["24.21.3", "linux"]]) assert.equal(nodeSupported(version, platform), true, `${version} ${platform}`);
  for (const [version, platform] of [["22.12.0", "linux"], ["25.0.0", "darwin"], ["24.15.0", "win32"], ["24.15", "linux"], ["124.0.0", "linux"]]) assert.equal(nodeSupported(version, platform), false, `${version} ${platform}`);
});
