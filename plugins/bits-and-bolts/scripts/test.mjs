import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";

import { build } from "esbuild";

await mkdir(".local", { recursive: true });
await Promise.all(
  [
    "src/server/catalog.test.ts",
    "src/app/viewer/inspection.test.ts",
    "src/app/shared/base64.test.ts",
  ].map((entry) =>
    build({
      bundle: true,
      entryPoints: [entry],
      format: "esm",
      loader: { ".stl": "text" },
      outfile: `.local/${entry.split("/").pop().replace(".ts", ".mjs")}`,
      platform: "node",
    }),
  ),
);
await import("../.local/catalog.test.mjs");

await import("../.local/inspection.test.mjs");

await import("../.local/base64.test.mjs");

const app = await readFile("dist/app.html", "utf8").catch(() => null);
if (app) {
  assert.match(app, /Invalid input/);
  for (const message of [
    "Ungültige Eingabe",
    "Entrée invalide",
    "無効な入力",
  ]) {
    assert.equal(
      app.includes(message),
      false,
      `bundled app should not include ${message}`,
    );
  }
}
