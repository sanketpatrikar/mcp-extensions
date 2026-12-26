import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeBase64 } from "./base64.js";

test("decodeBase64 matches the platform decoder", () => {
  const source = Uint8Array.from({ length: 1024 }, (_, index) => index % 256);
  const encoded = Buffer.from(source).toString("base64");
  assert.deepEqual(decodeBase64(encoded), source);
  assert.deepEqual(decodeBase64(""), new Uint8Array());
  assert.throws(() => decodeBase64("!!!!"));
});
