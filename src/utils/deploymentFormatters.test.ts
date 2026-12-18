import test from "node:test";
import assert from "node:assert/strict";
import {
  filterDeploymentRuns,
  formatBytes,
  formatDuration,
  parseSseChunkBuffer,
  summarizeManifest,
} from "./deploymentFormatters";
import type { DeploymentRun } from "../types/deployment";

test("formatBytes and formatDuration format units cleanly", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.50 KB");
  assert.equal(formatBytes(12 * 1024 * 1024), "12.0 MB");
  assert.equal(formatDuration(420), "420 ms");
  assert.equal(formatDuration(3450), "3.5s");
  assert.equal(formatDuration(75000), "1m 15s");
});

test("summarizeManifest calculates total bytes and detects _redirects", () => {
  const summary = summarizeManifest([
    { path: "/index.html", hash: "a".repeat(32), contentType: "text/html", sizeBytes: 1200 },
    { path: "/_redirects", hash: "b".repeat(32), contentType: "text/plain", sizeBytes: 20 },
  ]);
  assert.equal(summary.fileCount, 2);
  assert.equal(summary.totalBytes, 1220);
  assert.equal(summary.hasSpaRedirects, true);
});

test("filterDeploymentRuns filters by query and status", () => {
  const runs: DeploymentRun[] = [
    {
      id: "1",
      fileName: "marketing-vite.zip",
      fileSizeBytes: 1000,
      createdAt: "2026-12-17T10:00:00.000Z",
      status: "success",
      dryRun: false,
      url: "https://marketing.pages.dev",
      error: null,
      durationMs: 2400,
      attemptsUsed: 1,
      plan: {
        isStatic: false,
        installCommand: "npm install",
        buildCommand: "npm run build",
        outputDir: "dist",
        needsSpaRedirect: true,
      },
      patches: [],
      manifest: [],
      logs: [],
    },
    {
      id: "2",
      fileName: "broken-next.zip",
      fileSizeBytes: 2000,
      createdAt: "2026-12-17T11:00:00.000Z",
      status: "failed",
      dryRun: true,
      url: null,
      error: "TS2304 error",
      durationMs: 5000,
      attemptsUsed: 3,
      plan: null,
      patches: [],
      manifest: [],
      logs: [],
    },
  ];

  assert.equal(filterDeploymentRuns(runs, "", "all").length, 2);
  assert.equal(filterDeploymentRuns(runs, "", "failed").length, 1);
  assert.equal(filterDeploymentRuns(runs, "marketing", "all").length, 1);
  assert.equal(filterDeploymentRuns(runs, "TS2304", "all").length, 1);
});

test("parseSseChunkBuffer parses complete events and preserves trailing incomplete chunks", () => {
  const input =
    'event: stage\ndata: {"stage":"analyzing"}\n\n' +
    'event: log\ndata: {"line":"hello"}\n\n' +
    'event: manifest\ndata: {"partial":';

  const { messages, remainder } = parseSseChunkBuffer(input);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].event, "stage");
  assert.deepEqual(messages[0].data, { stage: "analyzing" });
  assert.equal(messages[1].event, "log");
  assert.deepEqual(messages[1].data, { line: "hello" });
  assert.equal(remainder, 'event: manifest\ndata: {"partial":');
});
