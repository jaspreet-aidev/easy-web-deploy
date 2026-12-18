import type { DeploymentRun, ManifestEntry } from "../types/deployment";

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

export function formatTimestamp(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function summarizeManifest(manifest: ManifestEntry[]): {
  fileCount: number;
  totalBytes: number;
  hasSpaRedirects: boolean;
} {
  let totalBytes = 0;
  let hasSpaRedirects = false;
  for (const item of manifest) {
    totalBytes += item.sizeBytes || 0;
    if (item.path === "/_redirects") {
      hasSpaRedirects = true;
    }
  }
  return {
    fileCount: manifest.length,
    totalBytes,
    hasSpaRedirects,
  };
}

export function filterDeploymentRuns(
  runs: DeploymentRun[],
  query: string,
  statusFilter: "all" | "success" | "failed"
): DeploymentRun[] {
  const normalizedQuery = query.trim().toLowerCase();
  return runs.filter((run) => {
    if (statusFilter !== "all" && run.status !== statusFilter) {
      return false;
    }
    if (!normalizedQuery) return true;
    const matchesFile = run.fileName.toLowerCase().includes(normalizedQuery);
    const matchesUrl = (run.url || "").toLowerCase().includes(normalizedQuery);
    const matchesOutput = (run.plan?.outputDir || "").toLowerCase().includes(normalizedQuery);
    const matchesError = (run.error || "").toLowerCase().includes(normalizedQuery);
    return matchesFile || matchesUrl || matchesOutput || matchesError;
  });
}

export interface ParsedSseMessage {
  event: string;
  data: unknown;
}

export function parseSseChunkBuffer(
  buffer: string
): { messages: ParsedSseMessage[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const remainder = blocks.pop() ?? "";
  const messages: ParsedSseMessage[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "message";
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (dataLines.length === 0) continue;
    const rawJson = dataLines.join("\n");
    try {
      messages.push({ event: eventName, data: JSON.parse(rawJson) });
    } catch {
      messages.push({ event: eventName, data: rawJson });
    }
  }

  return { messages, remainder };
}
