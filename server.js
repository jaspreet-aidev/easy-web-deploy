import "dotenv/config";
import express from "express";
import multer from "multer";
import AdmZip from "adm-zip";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { exec as execCallback } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { GoogleGenAI } from "@google/genai";

const execAsync = promisify(execCallback);

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10000;
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 60000;
const COMMAND_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_BUILD_ATTEMPTS = 3;
const MAX_TREE_DEPTH = 3;
const MAX_TREE_LINES = 400;
const MAX_ERROR_LINES = 100;
const CF_UPLOAD_BATCH_MAX_FILES = 500;
const CF_UPLOAD_BATCH_MAX_BYTES = 40 * 1024 * 1024;

const IGNORED_ZIP_SEGMENTS = new Set(["node_modules", ".git", "__MACOSX"]);
const IGNORED_OUTPUT_NAMES = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db"]);
const ALLOWED_COMMAND_BINARIES = new Set([
  "npm",
  "npx",
  "yarn",
  "pnpm",
  "bun",
  "node",
  "tsc",
  "vite",
  "next",
  "react-scripts",
]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
};

export class PipelineError extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.name = "PipelineError";
    this.statusCode = statusCode;
  }
}

export function getContentType(filePath) {
  const baseName = path.basename(filePath);
  if (baseName === "_redirects" || baseName === "_headers") {
    return "text/plain; charset=utf-8";
  }
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

export function getLastLines(text, maxLines = MAX_ERROR_LINES) {
  if (!text) return "";
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  if (lines.length <= maxLines) {
    return lines.join("\n").trim();
  }
  return lines.slice(-maxLines).join("\n").trim();
}

export function validateSafeCommand(command, label = "command") {
  const trimmed = String(command ?? "").trim();
  if (!trimmed) return "";

  if (/[;|`$<>\n\r]/.test(trimmed)) {
    throw new PipelineError(
      `Rejected unsafe ${label}: disallowed shell metacharacters detected.`,
      400
    );
  }

  const segments = trimmed
    .split("&&")
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (segments.length === 0) {
    throw new PipelineError(`Rejected empty ${label} segment.`, 400);
  }

  for (const segment of segments) {
    const tokens = segment.split(/\s+/);
    const binary = tokens[0];
    if (!ALLOWED_COMMAND_BINARIES.has(binary)) {
      throw new PipelineError(
        `Rejected ${label}: binary "${binary}" is not in the build allowlist.`,
        400
      );
    }
    for (const token of tokens) {
      if (token.includes("..")) {
        throw new PipelineError(
          `Rejected ${label}: parent path traversal ("..") is not allowed.`,
          400
        );
      }
    }
  }

  return trimmed;
}

export function resolveInsideDirectory(baseDir, targetRelativePath, allowBaseSelf = false) {
  const resolvedBase = path.resolve(baseDir);
  const cleaned = String(targetRelativePath ?? ".")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const resolvedTarget = path.resolve(resolvedBase, cleaned || ".");

  if (allowBaseSelf && resolvedTarget === resolvedBase) {
    return resolvedTarget;
  }
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new PipelineError(
      `Path escapes project directory: "${targetRelativePath}"`,
      400
    );
  }
  return resolvedTarget;
}

export function isZipBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const sig = buffer.subarray(0, 4);
  return (
    (sig[0] === 0x50 && sig[1] === 0x4b && sig[2] === 0x03 && sig[3] === 0x04) ||
    (sig[0] === 0x50 && sig[1] === 0x4b && sig[2] === 0x05 && sig[3] === 0x06) ||
    (sig[0] === 0x50 && sig[1] === 0x4b && sig[2] === 0x07 && sig[3] === 0x08)
  );
}

export async function extractZipSafely(zipBuffer, workDir) {
  if (!isZipBuffer(zipBuffer)) {
    throw new PipelineError("Uploaded file is not a valid .zip archive.", 400);
  }

  const resolvedWorkDir = path.resolve(workDir);
  await fs.mkdir(resolvedWorkDir, { recursive: true });

  let zip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch (err) {
    throw new PipelineError(`Failed to parse .zip archive: ${err.message}`, 400);
  }

  const entries = zip.getEntries();
  if (entries.length === 0) {
    throw new PipelineError("Uploaded .zip archive is empty.", 400);
  }
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new PipelineError(
      `Archive exceeds maximum allowed entry count (${MAX_ZIP_ENTRIES}).`,
      400
    );
  }

  let totalUncompressedBytes = 0;
  let extractedFilesCount = 0;

  for (const entry of entries) {
    const normalized = entry.entryName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized) continue;

    const segments = normalized.split("/").filter(Boolean);
    if (segments.length === 0) continue;

    if (segments.some((seg) => IGNORED_ZIP_SEGMENTS.has(seg))) {
      continue;
    }

    if (segments.some((seg) => seg === "." || seg === "..")) {
      throw new PipelineError(
        `Unsafe path traversal entry in archive: "${entry.entryName}"`,
        400
      );
    }

    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      continue;
    }

    const destPath = path.resolve(resolvedWorkDir, segments.join(path.sep));
    if (!destPath.startsWith(resolvedWorkDir + path.sep)) {
      throw new PipelineError(
        `Archive entry escapes temporary workspace: "${entry.entryName}"`,
        400
      );
    }

    if (entry.isDirectory) {
      await fs.mkdir(destPath, { recursive: true });
      continue;
    }

    const declaredSize = Number(entry.header.size || 0);
    if (declaredSize < 0 || totalUncompressedBytes + declaredSize > MAX_UNCOMPRESSED_BYTES) {
      throw new PipelineError(
        "Archive exceeds maximum allowed uncompressed size (512 MB).",
        400
      );
    }

    const fileData = entry.getData();
    totalUncompressedBytes += fileData.length;
    if (totalUncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new PipelineError(
        "Archive exceeds maximum allowed uncompressed size (512 MB).",
        400
      );
    }

    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await fs.writeFile(destPath, fileData);
    extractedFilesCount += 1;
  }

  if (extractedFilesCount === 0) {
    throw new PipelineError(
      "Archive contained no deployable files after excluding node_modules and .git.",
      400
    );
  }

  const topEntries = await fs.readdir(resolvedWorkDir, { withFileTypes: true });
  const visibleTopEntries = topEntries.filter((entry) => !entry.name.startsWith("."));
  if (visibleTopEntries.length === 1 && visibleTopEntries[0].isDirectory()) {
    const candidateRoot = path.join(resolvedWorkDir, visibleTopEntries[0].name);
    const innerEntries = await fs.readdir(candidateRoot);
    if (
      innerEntries.includes("package.json") ||
      innerEntries.includes("index.html") ||
      innerEntries.length > 0
    ) {
      return candidateRoot;
    }
  }

  return resolvedWorkDir;
}

export async function scanDirectoryTree(rootDir, maxDepth = MAX_TREE_DEPTH) {
  const lines = [];

  async function walk(currentDir, depth, prefix) {
    if (depth > maxDepth || lines.length >= MAX_TREE_LINES) return;

    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (lines.length >= MAX_TREE_LINES) {
        lines.push(`${prefix}... (truncated)`);
        return;
      }
      if (IGNORED_ZIP_SEGMENTS.has(entry.name)) continue;

      if (entry.isDirectory()) {
        lines.push(`${prefix}${entry.name}/`);
        if (depth < maxDepth) {
          await walk(path.join(currentDir, entry.name), depth + 1, `${prefix}  `);
        }
      } else {
        lines.push(`${prefix}${entry.name}`);
      }
    }
  }

  await walk(rootDir, 1, "");
  return lines.join("\n");
}

async function readOptionalFile(filePath, maxBytes = 32000) {
  try {
    const content = await fs.readFile(filePath, "utf8");
    if (content.length > maxBytes) {
      return `${content.slice(0, maxBytes)}\n... [truncated at ${maxBytes} chars]`;
    }
    return content;
  } catch {
    return null;
  }
}

async function collectProjectContextFiles(projectDir, errorText = "") {
  const candidateFiles = [
    "package.json",
    "vite.config.js",
    "vite.config.ts",
    "vite.config.mjs",
    "vite.config.cjs",
    "tsconfig.json",
    "tsconfig.app.json",
    "tsconfig.node.json",
    "next.config.js",
    "next.config.mjs",
    "next.config.ts",
    "postcss.config.js",
    "postcss.config.cjs",
    "tailwind.config.js",
    "tailwind.config.ts",
    "index.html",
  ];

  const referencedPaths = new Set();
  if (errorText) {
    const pathMatches = errorText.matchAll(
      /(?:^|[\s("'`:])((?:src|app|pages|components|lib|utils|public)\/[A-Za-z0-9_./-]+\.(?:tsx?|jsx?|mjs|cjs|css|scss|json|html))/gm
    );
    for (const match of pathMatches) {
      referencedPaths.add(match[1]);
    }
  }

  const allTargets = [...new Set([...candidateFiles, ...referencedPaths])];
  const collected = {};

  for (const relPath of allTargets) {
    let resolved;
    try {
      resolved = resolveInsideDirectory(projectDir, relPath, false);
    } catch {
      continue;
    }
    const segs = relPath.split("/");
    if (segs.some((s) => IGNORED_ZIP_SEGMENTS.has(s))) continue;

    const content = await readOptionalFile(resolved, 24000);
    if (content !== null) {
      collected[relPath] = content;
    }
  }

  return collected;
}

function getGeminiClient(aiClient, apiKey) {
  if (aiClient) return aiClient;
  if (!apiKey) {
    throw new PipelineError(
      "GEMINI_API_KEY is not configured in environment variables.",
      500
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

function parseJsonResponse(interaction, contextLabel) {
  const rawText = interaction?.output_text?.trim();
  if (!rawText) {
    throw new PipelineError(
      `Gemini returned an empty response during ${contextLabel}.`,
      502
    );
  }

  const cleaned = rawText
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new PipelineError(
      `Failed to parse Gemini JSON output during ${contextLabel}: ${err.message}`,
      502
    );
  }
}

export async function analyzeProjectWithGemini(
  ai,
  projectDir,
  directoryTree,
  packageJsonText
) {
  const configContext = await collectProjectContextFiles(projectDir);
  const configSummary = Object.entries(configContext)
    .filter(([name]) => name !== "package.json")
    .map(([name, content]) => `--- ${name} ---\n${content}`)
    .join("\n\n");

  const prompt = [
    "Analyze this frontend project and determine how to build and deploy it as static assets.",
    "",
    "Directory Tree (up to 3 levels):",
    directoryTree || "(empty)",
    "",
    "package.json:",
    packageJsonText || "(no package.json present)",
    "",
    configSummary ? `Relevant Config Files:\n${configSummary}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const interaction = await ai.interactions.create({
    model: GEMINI_MODEL,
    store: false,
    system_instruction: [
      "You are a senior DevOps engineer configuring automated frontend deployments for Cloudflare Pages.",
      "Rules:",
      "- Set isStatic=true ONLY if there is no build step needed (e.g. plain HTML/CSS/JS with no bundler or no package.json build script).",
      "- If isStatic=true, set installCommand='', buildCommand='', and outputDir='.' (or the static subfolder such as 'public' if root has no index.html).",
      "- If isStatic=false and package.json has no dependencies or devDependencies, set installCommand=''. Otherwise prefer 'npm install --legacy-peer-deps' when React/peer dependency conflicts are likely, or 'npm install'.",
      "- Set buildCommand to the standard build script (e.g. 'npm run build'). For Next.js projects, check next.config.* for static export and use 'npm run build' with outputDir='out'.",
      "- Typical outputDir values: 'dist' (Vite), 'build' (CRA), 'out' (Next.js static export), or '.' (plain static).",
      "- Set needsSpaRedirect=true if client-side routing (react-router, react-router-dom, @tanstack/react-router, wouter, vue-router, etc.) is present in package.json or config, and false for multi-page or static exports that emit per-route HTML.",
    ].join("\n"),
    input: prompt,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: {
        type: "object",
        properties: {
          isStatic: {
            type: "boolean",
            description: "True if plain HTML/CSS/JS needing no build step.",
          },
          installCommand: {
            type: "string",
            description: "Install command such as npm install --legacy-peer-deps, or empty if static.",
          },
          buildCommand: {
            type: "string",
            description: "Build command such as npm run build, or empty if static.",
          },
          outputDir: {
            type: "string",
            description: "Relative output directory containing compiled static assets (dist, build, out, or .).",
          },
          needsSpaRedirect: {
            type: "boolean",
            description: "True if SPA client-side routing is detected.",
          },
        },
        required: [
          "isStatic",
          "installCommand",
          "buildCommand",
          "outputDir",
          "needsSpaRedirect",
        ],
      },
    },
  });

  const parsed = parseJsonResponse(interaction, "project analysis");
  const isStatic = Boolean(parsed.isStatic);
  const installCommand = isStatic
    ? ""
    : validateSafeCommand(
        parsed.installCommand ?? "npm install --legacy-peer-deps",
        "installCommand"
      );
  const buildCommand = isStatic
    ? ""
    : validateSafeCommand(parsed.buildCommand || "npm run build", "buildCommand");
  const outputDir = String(parsed.outputDir || ".").trim() || ".";
  resolveInsideDirectory(projectDir, outputDir, true);

  return {
    isStatic,
    installCommand,
    buildCommand,
    outputDir,
    needsSpaRedirect: Boolean(parsed.needsSpaRedirect),
  };
}

export async function requestAutoFixFromGemini(
  ai,
  { projectDir, failedStage, errorLogTail, installCommand, buildCommand, outputDir }
) {
  const filesContext = await collectProjectContextFiles(projectDir, errorLogTail);
  const formattedFiles = Object.entries(filesContext)
    .map(([filePath, content]) => `=== ${filePath} ===\n${content}`)
    .join("\n\n");

  const prompt = [
    `The ${failedStage} step failed during deployment.`,
    `Current installCommand: ${installCommand || "(none)"}`,
    `Current buildCommand: ${buildCommand || "(none)"}`,
    `Configured outputDir: ${outputDir}`,
    "",
    "Last 100 lines of build output (stderr/stdout):",
    errorLogTail || "(no output captured)",
    "",
    "Project configuration and referenced files:",
    formattedFiles || "(no config files found)",
  ].join("\n");

  const interaction = await ai.interactions.create({
    model: GEMINI_MODEL,
    store: false,
    generation_config: { thinking_level: "low" },
    system_instruction: [
      "You are an autonomous DevOps and frontend build-repair engineer.",
      "Diagnose the build or install failure and return exact, complete file replacements (not unified diffs) for the broken files.",
      "Common fixes include: adding missing packages to package.json, fixing broken relative imports, fixing TypeScript strict type/tsconfig errors, adding base: './' or fixing Vite/Next config issues.",
      "Only provide relative file paths inside the project root (e.g. 'package.json', 'vite.config.ts', 'tsconfig.json', 'src/App.tsx').",
      "If the install or build command itself needs adjustment (e.g. adding --legacy-peer-deps), return updatedInstallCommand or updatedBuildCommand.",
    ].join("\n"),
    input: prompt,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: {
        type: "object",
        properties: {
          diagnosis: {
            type: "string",
            description: "Concise root-cause diagnosis of the build failure.",
          },
          updatedInstallCommand: {
            type: "string",
            description: "Optional replacement install command, or empty string to keep current.",
          },
          updatedBuildCommand: {
            type: "string",
            description: "Optional replacement build command, or empty string to keep current.",
          },
          patches: {
            type: "array",
            description: "Complete updated file contents to apply to disk.",
            items: {
              type: "object",
              properties: {
                filePath: {
                  type: "string",
                  description: "Relative path from project root.",
                },
                content: {
                  type: "string",
                  description: "Complete updated content of the file.",
                },
              },
              required: ["filePath", "content"],
            },
          },
        },
        required: ["diagnosis", "patches"],
      },
    },
  });

  const parsed = parseJsonResponse(interaction, "auto-fix generation");
  return {
    diagnosis: String(parsed.diagnosis || "Applied automated repair."),
    updatedInstallCommand: parsed.updatedInstallCommand
      ? validateSafeCommand(parsed.updatedInstallCommand, "updatedInstallCommand")
      : "",
    updatedBuildCommand: parsed.updatedBuildCommand
      ? validateSafeCommand(parsed.updatedBuildCommand, "updatedBuildCommand")
      : "",
    patches: Array.isArray(parsed.patches) ? parsed.patches : [],
  };
}

export async function applyPatchesSafely(projectDir, patches) {
  const applied = [];

  for (const patch of patches) {
    if (!patch || typeof patch.filePath !== "string" || typeof patch.content !== "string") {
      continue;
    }

    const normalizedRel = patch.filePath.replace(/\\/g, "/").replace(/^\/+/, "");
    const segments = normalizedRel.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => IGNORED_ZIP_SEGMENTS.has(seg))) {
      throw new PipelineError(
        `Rejected patch to protected path: "${patch.filePath}"`,
        400
      );
    }

    const targetPath = resolveInsideDirectory(projectDir, normalizedRel, false);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, patch.content, "utf8");
    applied.push(normalizedRel);
  }

  return applied;
}

export async function runShellCommand(command, cwd, { isInstall = false, execFn = execAsync } = {}) {
  const env = {
    ...process.env,
    CI: "true",
    NODE_ENV: isInstall ? "development" : "production",
  };

  try {
    const result = await execFn(command, {
      cwd,
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_MAX_BUFFER_BYTES,
      env,
    });
    return {
      stdout: result?.stdout || "",
      stderr: result?.stderr || "",
    };
  } catch (err) {
    const combinedOutput = [err.stderr || "", err.stdout || "", err.message || ""]
      .filter(Boolean)
      .join("\n");
    const error = new PipelineError(
      err.killed
        ? `Command "${command}" timed out after ${COMMAND_TIMEOUT_MS / 1000}s.`
        : `Command "${command}" failed with exit code ${err.code ?? "non-zero"}.`,
      422
    );
    error.tailOutput = getLastLines(combinedOutput, MAX_ERROR_LINES);
    throw error;
  }
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureSpaRedirects(outputDir) {
  const redirectsPath = path.join(outputDir, "_redirects");
  const spaRule = "/* /index.html 200";

  let existing = "";
  if (await pathExists(redirectsPath)) {
    existing = await fs.readFile(redirectsPath, "utf8");
    const lines = existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.includes(spaRule)) {
      return false;
    }
  }

  const nextContent = existing.trim()
    ? `${existing.trimEnd()}\n${spaRule}\n`
    : `${spaRule}\n`;
  await fs.writeFile(redirectsPath, nextContent, "utf8");
  return true;
}

export function computeCloudflareAssetHash(fileBuffer, filePath) {
  const base64Content = fileBuffer.toString("base64");
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const payload = Buffer.from(base64Content + ext, "utf8");
  return bytesToHex(blake3(payload)).slice(0, 32);
}

async function collectOutputFiles(outputDir) {
  const files = [];

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_OUTPUT_NAMES.has(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const relPosix = path.relative(outputDir, fullPath).split(path.sep).join("/");
        const webPath = `/${relPosix}`;
        const buffer = await fs.readFile(fullPath);
        const hash = computeCloudflareAssetHash(buffer, fullPath);
        files.push({
          webPath,
          hash,
          base64: buffer.toString("base64"),
          contentType: getContentType(fullPath),
        });
      }
    }
  }

  await walk(outputDir);
  return files;
}

async function parseCloudflareResponse(response, stepName) {
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!response.ok || (json && json.success === false)) {
    const cfErrors = json?.errors?.map((e) => `${e.code ?? ""}: ${e.message}`).join("; ");
    const detail = cfErrors || text || `HTTP ${response.status}`;
    throw new PipelineError(`Cloudflare API error at ${stepName}: ${detail}`, 502);
  }

  return json;
}

export async function deployToCloudflarePages(
  outputDir,
  { accountId, apiToken, projectName, fetchFn = fetch, log = () => {} }
) {
  if (!accountId || !apiToken || !projectName) {
    throw new PipelineError(
      "Missing Cloudflare Pages configuration (CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, CLOUDFLARE_PROJECT_NAME).",
      500
    );
  }

  const assets = await collectOutputFiles(outputDir);
  if (assets.length === 0) {
    throw new PipelineError(`Output directory "${outputDir}" contains no files to deploy.`, 422);
  }

  const manifest = {};
  const uniqueAssetByHash = new Map();
  for (const asset of assets) {
    manifest[asset.webPath] = asset.hash;
    if (!uniqueAssetByHash.has(asset.hash)) {
      uniqueAssetByHash.set(asset.hash, asset);
    }
  }
  const uniqueHashes = [...uniqueAssetByHash.keys()];
  log(`Prepared Cloudflare manifest for ${assets.length} files (${uniqueHashes.length} unique assets).`);

  const cfApiBase = "https://api.cloudflare.com/client/v4";
  const tokenResp = await fetchFn(
    `${cfApiBase}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(projectName)}/upload-token`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${apiToken}` },
    }
  );
  const tokenJson = await parseCloudflareResponse(tokenResp, "upload-token");
  const uploadJwt = tokenJson?.result?.jwt;
  if (!uploadJwt) {
    throw new PipelineError("Cloudflare upload-token response did not include a JWT.", 502);
  }

  const checkResp = await fetchFn(`${cfApiBase}/pages/assets/check-missing`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${uploadJwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ hashes: uniqueHashes }),
  });
  const checkJson = await parseCloudflareResponse(checkResp, "check-missing");
  const missingHashes = Array.isArray(checkJson?.result) ? checkJson.result : uniqueHashes;
  log(`Cloudflare requested ${missingHashes.length} missing asset(s) for upload.`);

  if (missingHashes.length > 0) {
    let batch = [];
    let batchBytes = 0;

    const flushBatch = async () => {
      if (batch.length === 0) return;
      const uploadResp = await fetchFn(`${cfApiBase}/pages/assets/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${uploadJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(batch),
      });
      await parseCloudflareResponse(uploadResp, "assets/upload");
      batch = [];
      batchBytes = 0;
    };

    for (const hash of missingHashes) {
      const asset = uniqueAssetByHash.get(hash);
      if (!asset) continue;

      const payloadItem = {
        key: asset.hash,
        value: asset.base64,
        metadata: { contentType: asset.contentType },
        base64: true,
      };
      const itemSize = Buffer.byteLength(asset.base64, "utf8");

      if (
        batch.length > 0 &&
        (batch.length >= CF_UPLOAD_BATCH_MAX_FILES ||
          batchBytes + itemSize > CF_UPLOAD_BATCH_MAX_BYTES)
      ) {
        await flushBatch();
      }

      batch.push(payloadItem);
      batchBytes += itemSize;
    }

    await flushBatch();
    log("Uploaded missing assets to Cloudflare Pages.");
  }

  const upsertResp = await fetchFn(`${cfApiBase}/pages/assets/upsert-hashes`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${uploadJwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ hashes: uniqueHashes }),
  });
  await parseCloudflareResponse(upsertResp, "upsert-hashes");

  const formData = new FormData();
  formData.append("manifest", JSON.stringify(manifest));

  const deployResp = await fetchFn(
    `${cfApiBase}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(projectName)}/deployments`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}` },
      body: formData,
    }
  );
  const deployJson = await parseCloudflareResponse(deployResp, "create-deployment");
  const liveUrl = deployJson?.result?.url || `https://${projectName}.pages.dev`;

  log(`Cloudflare Pages deployment live at ${liveUrl}`);
  return liveUrl;
}

export async function collectOutputManifestSummary(outputDir) {
  const assets = await collectOutputFiles(outputDir);
  return assets.map((asset) => ({
    path: asset.webPath,
    hash: asset.hash,
    contentType: asset.contentType,
    sizeBytes: Buffer.from(asset.base64, "base64").length,
  }));
}

function buildSampleZipBuffer(sampleId) {
  const zip = new AdmZip();

  if (sampleId === "static-spa") {
    zip.addFile(
      "index.html",
      Buffer.from(
        `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Sample Static SPA</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <main>
      <h1>Static SPA Sample</h1>
      <p>Deployed via Autonomous AI Deployment Engine.</p>
      <nav>
        <a href="/dashboard">Dashboard</a>
        <a href="/settings">Settings</a>
      </nav>
    </main>
    <script src="./app.js"></script>
  </body>
</html>
`,
        "utf8"
      )
    );
    zip.addFile(
      "styles.css",
      Buffer.from(
        `body { font-family: system-ui, sans-serif; margin: 2rem; color: #0f172a; }
main { max-width: 640px; }
nav a { margin-right: 1rem; color: #2563eb; }
`,
        "utf8"
      )
    );
    zip.addFile(
      "app.js",
      Buffer.from(
        `console.log("Static SPA bundle initialized at", window.location.pathname);
`,
        "utf8"
      )
    );
    return { filename: "sample-static-spa.zip", buffer: zip.toBuffer() };
  }

  if (sampleId === "broken-build") {
    zip.addFile(
      "package.json",
      Buffer.from(
        JSON.stringify(
          {
            name: "sample-broken-vite-app",
            private: true,
            version: "1.0.0",
            type: "module",
            scripts: {
              build: "node build.mjs",
            },
          },
          null,
          2
        ),
        "utf8"
      )
    );
    zip.addFile(
      "vite.config.js",
      Buffer.from(
        `export default {
  base: "/wrong-subpath/",
  build: { outDir: "dist" }
};
`,
        "utf8"
      )
    );
    zip.addFile(
      "src/config.json",
      Buffer.from(
        JSON.stringify(
          {
            appTitle: "Broken Sample App",
            enableStrictCheck: true,
            missingExportFixed: false,
          },
          null,
          2
        ),
        "utf8"
      )
    );
    zip.addFile(
      "build.mjs",
      Buffer.from(
        `import fs from "node:fs";
import path from "node:path";

const cfg = JSON.parse(fs.readFileSync(path.resolve("src/config.json"), "utf8"));
if (!cfg.missingExportFixed) {
  console.error("Build error in src/config.json: missingExportFixed must be true before bundling.");
  process.exit(1);
}

fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync(
  "dist/index.html",
  "<!doctype html><html><body><h1>" + cfg.appTitle + "</h1></body></html>",
  "utf8"
);
console.log("Compiled dist/index.html successfully.");
`,
        "utf8"
      )
    );
    return { filename: "sample-broken-build.zip", buffer: zip.toBuffer() };
  }

  return null;
}

async function executeDeploymentPipeline({
  uploadedFile,
  aiClient,
  execFn,
  fetchFn,
  env,
  tmpBaseDir,
  dryRun = false,
  onEvent = () => {},
}) {
  const logs = [];
  const patchesApplied = [];
  const log = (message) => {
    const entry = `[${new Date().toISOString()}] ${message}`;
    logs.push(entry);
    onEvent("log", { line: entry });
  };

  const deployId = randomUUID();
  const workDir = path.join(tmpBaseDir, `deploy-${deployId}`);
  const startedAt = Date.now();

  try {
    onEvent("stage", { stage: "extracting" });
    log(`Extracting "${uploadedFile.originalname || "project.zip"}" into ${workDir}...`);
    const projectDir = await extractZipSafely(uploadedFile.buffer, workDir);
    log(`Extraction complete. Project root: ${projectDir}`);

    const directoryTree = await scanDirectoryTree(projectDir, MAX_TREE_DEPTH);
    const packageJsonPath = path.join(projectDir, "package.json");
    const packageJsonText = await readOptionalFile(packageJsonPath, 32000);

    onEvent("stage", { stage: "analyzing" });
    const ai = getGeminiClient(aiClient, env.GEMINI_API_KEY);
    log(`Analyzing project structure with ${GEMINI_MODEL}...`);
    const plan = await analyzeProjectWithGemini(
      ai,
      projectDir,
      directoryTree,
      packageJsonText
    );
    onEvent("analysis", { plan });
    log(
      `Analysis result: isStatic=${plan.isStatic}, installCommand="${plan.installCommand}", buildCommand="${plan.buildCommand}", outputDir="${plan.outputDir}", needsSpaRedirect=${plan.needsSpaRedirect}`
    );

    let installCommand = plan.installCommand;
    let buildCommand = plan.buildCommand;
    let attemptsUsed = 0;

    if (!plan.isStatic) {
      let packageJsonChanged = true;
      let installSucceeded = false;
      let lastBuildPassed = false;

      for (let attempt = 1; attempt <= MAX_BUILD_ATTEMPTS; attempt += 1) {
        attemptsUsed = attempt;
        onEvent("stage", { stage: "building", attempt, maxAttempts: MAX_BUILD_ATTEMPTS });
        log(`Build attempt ${attempt}/${MAX_BUILD_ATTEMPTS} started.`);
        let currentStage = "build";
        let failedStage = null;
        let failureError = null;

        try {
          const nodeModulesExists = await pathExists(path.join(projectDir, "node_modules"));
          if (
            installCommand &&
            (!installSucceeded || packageJsonChanged || !nodeModulesExists)
          ) {
            currentStage = "install";
            log(`Running install: ${installCommand}`);
            await runShellCommand(installCommand, projectDir, {
              isInstall: true,
              execFn,
            });
            log("Install completed.");
            installSucceeded = true;
            packageJsonChanged = false;
          }

          if (buildCommand) {
            currentStage = "build";
            log(`Running build: ${buildCommand}`);
            await runShellCommand(buildCommand, projectDir, {
              isInstall: false,
              execFn,
            });
            log("Build completed successfully.");
          }

          lastBuildPassed = true;
          break;
        } catch (err) {
          failedStage = currentStage;
          if (failedStage === "install") {
            installSucceeded = false;
          }
          failureError = err;
          log(`Attempt ${attempt} failed during ${failedStage}: ${err.message}`);
          if (err.tailOutput) {
            log(`Error tail:\n${err.tailOutput}`);
          }
        }

        if (attempt >= MAX_BUILD_ATTEMPTS) {
          throw new PipelineError(
            `Build failed after ${MAX_BUILD_ATTEMPTS} attempts: ${failureError.message}`,
            422
          );
        }

        onEvent("stage", { stage: "healing", attempt, maxAttempts: MAX_BUILD_ATTEMPTS });
        log("Requesting automated fix patches from Gemini...");
        const fixPlan = await requestAutoFixFromGemini(ai, {
          projectDir,
          failedStage,
          errorLogTail: failureError.tailOutput || failureError.message,
          installCommand,
          buildCommand,
          outputDir: plan.outputDir,
        });
        log(`Gemini diagnosis: ${fixPlan.diagnosis}`);

        const patchedFiles = await applyPatchesSafely(projectDir, fixPlan.patches);
        if (patchedFiles.length > 0) {
          log(`Applied patches to: ${patchedFiles.join(", ")}`);
          patchesApplied.push({
            attempt,
            diagnosis: fixPlan.diagnosis,
            files: patchedFiles,
          });
          onEvent("patch", {
            attempt,
            diagnosis: fixPlan.diagnosis,
            files: patchedFiles,
          });
          if (patchedFiles.includes("package.json")) {
            packageJsonChanged = true;
          }
        }

        if (fixPlan.updatedInstallCommand) {
          installCommand = fixPlan.updatedInstallCommand;
          packageJsonChanged = true;
          log(`Updated installCommand to: ${installCommand}`);
        }
        if (fixPlan.updatedBuildCommand) {
          buildCommand = fixPlan.updatedBuildCommand;
          log(`Updated buildCommand to: ${buildCommand}`);
        }

        if (
          patchedFiles.length === 0 &&
          !fixPlan.updatedInstallCommand &&
          !fixPlan.updatedBuildCommand
        ) {
          throw new PipelineError(
            `Build failed and Gemini could not produce actionable patches: ${failureError.message}`,
            422
          );
        }
      }

      if (!lastBuildPassed) {
        throw new PipelineError("Build did not complete successfully.", 422);
      }
    } else {
      log("Static project detected; skipping install and build steps.");
    }

    const resolvedOutputDir = resolveInsideDirectory(projectDir, plan.outputDir, true);
    const outputExists = await pathExists(resolvedOutputDir);
    if (!outputExists) {
      throw new PipelineError(
        `Expected output directory "${plan.outputDir}" does not exist after build.`,
        422
      );
    }

    if (plan.needsSpaRedirect) {
      const wroteRedirects = await ensureSpaRedirects(resolvedOutputDir);
      log(
        wroteRedirects
          ? `Wrote SPA fallback rule ("/* /index.html 200") to ${plan.outputDir}/_redirects.`
          : `Verified SPA fallback rule already present in ${plan.outputDir}/_redirects.`
      );
    }

    const manifest = await collectOutputManifestSummary(resolvedOutputDir);
    onEvent("manifest", { manifest });

    let liveUrl = null;
    if (dryRun) {
      onEvent("stage", { stage: "verified" });
      log(
        `Build & Verify mode complete. Generated ${manifest.length} static asset(s) ready for Cloudflare Pages.`
      );
    } else {
      onEvent("stage", { stage: "uploading" });
      liveUrl = await deployToCloudflarePages(resolvedOutputDir, {
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
        apiToken: env.CLOUDFLARE_API_TOKEN,
        projectName: env.CLOUDFLARE_PROJECT_NAME,
        fetchFn,
        log,
      });
    }

    return {
      success: true,
      url: liveUrl,
      dryRun,
      durationMs: Date.now() - startedAt,
      attemptsUsed: plan.isStatic ? 0 : attemptsUsed,
      plan,
      patches: patchesApplied,
      manifest,
      logs,
    };
  } finally {
    try {
      await fs.rm(workDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.error(`Failed to remove temp directory ${workDir}:`, cleanupErr);
    }
  }
}

export async function createDeploymentApp(options = {}) {
  const {
    aiClient = null,
    execFn = execAsync,
    fetchFn = fetch,
    env = process.env,
    tmpBaseDir = "/tmp",
    serveFrontend = false,
  } = options;

  const app = express();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_UPLOAD_BYTES,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      const lowerName = (file.originalname || "").toLowerCase();
      const allowedMime =
        file.mimetype === "application/zip" ||
        file.mimetype === "application/x-zip-compressed" ||
        file.mimetype === "multipart/x-zip" ||
        (file.mimetype === "application/octet-stream" && lowerName.endsWith(".zip"));

      if (!lowerName.endsWith(".zip") && !allowedMime) {
        cb(new PipelineError("Only .zip archive uploads are supported.", 400));
        return;
      }
      cb(null, true);
    },
  });

  if (!serveFrontend) {
    app.get("/", (_req, res) => {
      res.json({
        status: "ok",
        service: "autonomous-deployment-engine",
        endpoints: {
          deploy: "POST /deploy",
          health: "GET /health",
        },
      });
    });
  }

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/config-status", (_req, res) => {
    res.json({
      geminiConfigured: Boolean(aiClient || env.GEMINI_API_KEY),
      cloudflareConfigured: Boolean(
        env.CLOUDFLARE_ACCOUNT_ID &&
          env.CLOUDFLARE_API_TOKEN &&
          env.CLOUDFLARE_PROJECT_NAME
      ),
      cloudflareProjectName: env.CLOUDFLARE_PROJECT_NAME || null,
    });
  });

  app.get("/api/samples/:sampleId", (req, res) => {
    const sample = buildSampleZipBuffer(req.params.sampleId);
    if (!sample) {
      return res.status(404).json({
        success: false,
        error: `Unknown sample archive "${req.params.sampleId}".`,
      });
    }
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${sample.filename}"`);
    return res.send(sample.buffer);
  });

  app.post("/deploy", upload.any(), async (req, res) => {
    const uploadedFile = req.file || (Array.isArray(req.files) ? req.files[0] : null);
    if (!uploadedFile || !uploadedFile.buffer) {
      return res.status(400).json({
        success: false,
        error: "Missing multipart .zip file upload.",
        logs: [],
      });
    }

    const capturedLogs = [];
    try {
      const result = await executeDeploymentPipeline({
        uploadedFile,
        aiClient,
        execFn,
        fetchFn,
        env,
        tmpBaseDir,
        dryRun: false,
        onEvent: (eventType, payload) => {
          if (eventType === "log" && payload?.line) {
            capturedLogs.push(payload.line);
          }
        },
      });
      return res.status(200).json({
        success: true,
        url: result.url,
        logs: result.logs,
      });
    } catch (err) {
      const statusCode = err instanceof PipelineError ? err.statusCode : 500;
      capturedLogs.push(`[${new Date().toISOString()}] Deployment aborted: ${err.message}`);
      return res.status(statusCode).json({
        success: false,
        error: err.message,
        logs: capturedLogs,
      });
    }
  });

  app.post("/api/deploy", upload.any(), async (req, res) => {
    const uploadedFile = req.file || (Array.isArray(req.files) ? req.files[0] : null);
    if (!uploadedFile || !uploadedFile.buffer) {
      return res.status(400).json({
        success: false,
        error: "Missing multipart .zip file upload.",
        logs: [],
      });
    }

    const dryRun = String(req.body?.dryRun ?? "").toLowerCase() === "true";

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const sendSse = (eventName, data) => {
      if (res.writableEnded) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const capturedLogs = [];
    try {
      const result = await executeDeploymentPipeline({
        uploadedFile,
        aiClient,
        execFn,
        fetchFn,
        env,
        tmpBaseDir,
        dryRun,
        onEvent: (eventType, payload) => {
          if (eventType === "log" && payload?.line) {
            capturedLogs.push(payload.line);
          }
          sendSse(eventType, payload);
        },
      });
      sendSse("complete", result);
    } catch (err) {
      const abortLine = `[${new Date().toISOString()}] Deployment aborted: ${err.message}`;
      capturedLogs.push(abortLine);
      sendSse("log", { line: abortLine });
      sendSse("pipeline_error", {
        success: false,
        error: err.message,
        statusCode: err instanceof PipelineError ? err.statusCode : 500,
        logs: capturedLogs,
      });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  if (serveFrontend) {
    if (env.NODE_ENV === "production") {
      const distDir = path.resolve("dist");
      app.use(express.static(distDir));
      app.get("*", (req, res, next) => {
        if (req.path.startsWith("/api/") || req.path === "/deploy" || req.path === "/health") {
          next();
          return;
        }
        res.sendFile(path.join(distDir, "index.html"));
      });
    } else {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    }
  }

  app.use((err, _req, res, _next) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({
        success: false,
        error: `Upload error: ${err.message}`,
        logs: [],
      });
    }
    const statusCode = err instanceof PipelineError ? err.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      error: err.message || "Internal server error",
      logs: [],
    });
  });

  return app;
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  const port = Number(process.env.PORT || 3000);
  const app = await createDeploymentApp({ serveFrontend: true });
  app.listen(port, "0.0.0.0", () => {
    console.log(`Autonomous AI Deployment Engine listening on port ${port}`);
  });
}
