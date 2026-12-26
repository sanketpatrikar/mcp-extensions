import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { error, log } from "node:console";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import {
  accountFromAuthorization,
  demoAccounts,
  handleDemoOAuth,
  requireAccountResponse,
} from "./auth.js";
import { createMemoryLibrary, uploadLimit, type Seed } from "./memory-store.js";
import { registerCadServer, cadImportSchema, cadResult } from "../register.js";
import { requestFormInput } from "@openai/mcp-extensions/server";
import { z } from "zod/v4";

const root = new URL("./", import.meta.url);
const seeds: Seed[] = JSON.parse(
  await readFile(new URL("catalog.json", root), "utf8"),
);
const library = createMemoryLibrary(seeds);
const html = await readFile(new URL("app.html", root), "utf8");
const icons = [
  {
    src:
      "data:image/svg+xml," +
      encodeURIComponent(await readFile(new URL("icon.svg", root), "utf8")),
    mimeType: "image/svg+xml",
    sizes: ["any"],
  },
];
type StaticAsset = {
  type: string;
  raw: Buffer;
  gzip: Buffer;
  etag: string;
  gzipEtag: string;
};

async function loadStaticAsset(url: URL, type: string): Promise<StaticAsset> {
  const raw = await readFile(url);
  const digest = createHash("sha256").update(raw).digest("base64url");
  return {
    type,
    raw,
    gzip: gzipSync(raw, { level: 6 }),
    etag: `"${digest}"`,
    gzipEtag: `"${digest}-gzip"`,
  };
}

const assets = new Map<string, { url: URL; type: string }>([
  [
    "/occt-import-js.wasm",
    { url: new URL("occt-import-js.wasm", root), type: "application/wasm" },
  ],
]);
for (const seed of seeds) {
  for (const path of [
    seed.assetPath,
    seed.assetPath.replace(/\.stl$/i, ".glb"),
  ]) {
    assets.set(`/models/${path}`, {
      url: new URL(`models/${path}`, root),
      type: path.endsWith(".glb")
        ? "model/gltf-binary"
        : "application/octet-stream",
    });
  }
}
const preparedAssets = new Map<string, Promise<StaticAsset>>();

function preparedAsset(path: string, asset: { url: URL; type: string }) {
  let pending = preparedAssets.get(path);
  if (!pending) {
    pending = loadStaticAsset(asset.url, asset.type).catch((error: unknown) => {
      preparedAssets.delete(path);
      throw error;
    });
    preparedAssets.set(path, pending);
  }
  return pending;
}

function acceptsGzip(request: Request) {
  return /\bgzip\b/i.test(request.headers.get("accept-encoding") ?? "");
}

function staticAssetResponse(asset: StaticAsset, request: Request) {
  const gzip = acceptsGzip(request);
  const etag = gzip ? asset.gzipEtag : asset.etag;
  const headers = {
    "Content-Type": asset.type,
    "Cache-Control": "public, max-age=3600",
    ETag: etag,
    Vary: "Accept-Encoding",
    ...(gzip ? { "Content-Encoding": "gzip" } : {}),
  };
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(new Uint8Array(gzip ? asset.gzip : asset.raw), {
    headers,
  });
}
// Give shared SDK tools CAD descriptions and app submission annotations.
const toolMetadata = {
  "settings.read": {
    description: "Read your units, grid, and default camera preferences.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  "settings.update": {
    description: "Update your units, grid, and default camera preferences.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
  },
  search_mentions: {
    description: "Find library parts to mention in a message.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
};
const mcp = createMcpHandler(
  async ({ requestInfo }) => {
    if (!requestInfo) throw Error("HTTP request context is required.");
    const authorization = requestInfo.headers.get("Authorization");
    const account = accountFromAuthorization(authorization);
    if (!account || !authorization)
      throw Error("Connect a demo library first.");
    const origin = new URL(requestInfo.url).origin;
    const server = new McpServer(
      {
        name: "bits-and-bolts-remote",
        title: "Bits & Bolts Remote",
        version: "1.0.1",
        icons,
      },
      { maxToolInputElements: 256 },
    );
    const store = library.connect(origin, account, authorization);
    server.registerTool(
      "cad.importPart",
      {
        title: "Add CAD file",
        description: "Add an uploaded CAD file to your library.",
        inputSchema: cadImportSchema.extend({ uploadPath: z.string() }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
        },
        _meta: { ui: { visibility: ["app"] } },
      },
      async (input) => cadResult({ part: await store.import(input) }),
    );
    registerCadServer({
      server: {
        server: server.server,
        registerResource: server.registerResource.bind(server),
        registerTool: ((
          name: Parameters<McpServer["registerTool"]>[0],
          definition: Parameters<McpServer["registerTool"]>[1],
          handler: Parameters<McpServer["registerTool"]>[2],
        ) => {
          return server.registerTool(
            name,
            {
              ...definition,
              ...toolMetadata[name as keyof typeof toolMetadata],
            },
            handler,
          );
        }) as McpServer["registerTool"],
      },
      title: "Bits & Bolts Remote",
      html,
      icons,
      store,
      partUriTemplate: "cad://bits-and-bolts/{id}",
      formats: ["stl", "3mf", "step", "stp"],
      assetOrigin: origin,
      wasm: { text: `${origin}/occt-import-js.wasm` },
      elicit: (context, params) =>
        requestFormInput(context, { ...params, key: "form" }),
    });
    return server;
  },
  { legacy: "stateless" },
);

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauth = await handleDemoOAuth(request);
  if (oauth) return oauth;
  if (url.pathname === "/bits-and-bolts/mcp") {
    return accountFromAuthorization(request.headers.get("Authorization"))
      ? mcp.fetch(request)
      : requireAccountResponse(url.origin);
  }
  if (url.pathname === "/bits-and-bolts/upload" && request.method === "POST") {
    const reader = request.body?.getReader();
    if (!reader) return new Response("No CAD file supplied.", { status: 400 });
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > uploadLimit) {
        await reader.cancel();
        return new Response("CAD file exceeds 50 MB.", { status: 413 });
      }
      chunks.push(chunk.value);
    }
    try {
      return Response.json({
        uploadPath: library.upload(
          url.searchParams.get("fileName") ?? "",
          Buffer.concat(chunks),
        ),
      });
    } catch (error) {
      return new Response(
        error instanceof Error ? error.message : "Upload failed.",
        { status: 400 },
      );
    }
  }
  const account = demoAccounts.find(
    (item) => item.id === url.searchParams.get("account"),
  );
  if (account && request.method === "GET") {
    const preview = /^\/bits-and-bolts\/previews\/([^/]+)\/([^/]+)$/.exec(
      url.pathname,
    );
    if (preview) {
      const image = library.preview(account, preview[1], preview[2]);
      return image
        ? new Response(image.bytes, {
            headers: { "Content-Type": image.mimeType },
          })
        : new Response("Not found", { status: 404 });
    }
    const file = /^\/bits-and-bolts\/files\/([^/]+)$/.exec(url.pathname);
    if (file) {
      const bytes = library.file(account, file[1]);
      return bytes
        ? new Response(Uint8Array.from(bytes), {
            headers: { "Content-Type": "application/octet-stream" },
          })
        : new Response("Not found", { status: 404 });
    }
  }
  const asset = assets.get(url.pathname);
  if (asset && request.method === "GET")
    return staticAssetResponse(
      await preparedAsset(url.pathname, asset),
      request,
    );
  if (url.pathname === "/" && request.method === "GET") {
    return new Response(
      "Bits & Bolts Remote\nConnect with OAuth at /bits-and-bolts/mcp.\nSettings, imported parts, and previews reset when this server restarts.\n",
      { headers: { "Content-Type": "text/plain" } },
    );
  }
  return new Response("Not found", { status: 404 });
}

const publicOrigin = process.env.PUBLIC_URL
  ? new URL(process.env.PUBLIC_URL).origin
  : null;
const port = Number(process.env.PORT ?? 3000);
createServer(async (req, res) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, MCP-Protocol-Version, MCP-Session-Id, MCP-Method, MCP-Name, Last-Event-ID",
    "Access-Control-Expose-Headers":
      "MCP-Session-Id, MCP-Protocol-Version, WWW-Authenticate, ETag",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...cors, "Cache-Control": "no-store" });
    res.end();
    return;
  }
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined)
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const request = new Request(
      new URL(req.url ?? "/", publicOrigin ?? `http://${req.headers.host}`),
      {
        method: req.method,
        headers,
        ...(!["GET", "HEAD"].includes(req.method ?? "GET")
          ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }
          : {}),
      },
    );
    const response = await route(request);
    const responseHeaders: Record<string, string> = {
      ...cors,
      ...Object.fromEntries(response.headers),
    };
    // Auth, MCP, uploads, and per-account files stay uncached.
    if (!response.headers.has("Cache-Control")) {
      responseHeaders["Cache-Control"] = "no-store";
    }
    res.writeHead(response.status, responseHeaders);
    if (response.body)
      await pipeline(
        Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
        res,
      );
    else res.end();
  } catch (cause) {
    error("Remote request failed", { error: cause });
    if (res.headersSent) res.destroy();
    else {
      res.writeHead(500, { ...cors, "Cache-Control": "no-store" });
      res.end("The remote CAD service could not complete the request.");
    }
  }
}).listen(port, process.env.HOST ?? "0.0.0.0", () => {
  log("Remote server started", {
    port,
    origin: publicOrigin,
    persistence: "memory",
  });
});
