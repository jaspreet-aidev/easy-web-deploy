import { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Search,
  Trash2,
} from "lucide-react";
import type { DeploymentRun } from "../types/deployment";
import {
  filterDeploymentRuns,
  formatBytes,
  formatDuration,
  formatTimestamp,
} from "../utils/deploymentFormatters";

interface HistoryViewProps {
  runs: DeploymentRun[];
  onClearHistory: () => void;
  onGoToDeploy: () => void;
}

export function HistoryView({
  runs,
  onClearHistory,
  onGoToDeploy,
}: HistoryViewProps) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "success" | "failed">("all");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    runs[0]?.id ?? null
  );

  const filteredRuns = filterDeploymentRuns(runs, query, statusFilter);
  const selectedRun =
    filteredRuns.find((run) => run.id === selectedRunId) || filteredRuns[0] || null;

  if (runs.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-12 text-center space-y-3">
        <h1 className="text-lg font-semibold text-slate-900">
          No deployments recorded yet
        </h1>
        <p className="text-sm text-slate-600 max-w-md mx-auto">
          Run your first frontend archive through the pipeline to inspect build logs, Gemini auto-healing patches, and generated asset manifests here.
        </p>
        <div className="pt-2">
          <button
            type="button"
            onClick={onGoToDeploy}
            className="px-4 py-2 min-h-[40px] rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition-colors"
          >
            Start First Deployment
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <label htmlFor="history-search" className="sr-only">
              Search deployment history
            </label>
            <input
              id="history-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search archive name, live URL, or error..."
              className="w-full pl-9 pr-3 py-2 min-h-[40px] text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-2 focus:outline-blue-600"
            />
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg">
              {(["all", "success", "failed"] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setStatusFilter(status)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md capitalize transition-colors whitespace-nowrap shrink-0 ${
                    statusFilter === status
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {status}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={onClearHistory}
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-lg border border-slate-200 text-xs font-medium text-slate-600 hover:text-red-700 hover:border-red-200 transition-colors whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              Clear
            </button>
          </div>
        </div>

        <div className="overflow-x-auto border-t border-slate-200">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2.5 pr-4 font-medium">Archive</th>
                <th className="py-2.5 px-3 font-medium">Status</th>
                <th className="py-2.5 px-3 font-medium">Mode</th>
                <th className="py-2.5 px-3 font-medium">Timestamp</th>
                <th className="py-2.5 px-3 font-medium text-right">Files</th>
                <th className="py-2.5 pl-3 font-medium text-right">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredRuns.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No matching runs found.
                  </td>
                </tr>
              ) : (
                filteredRuns.map((run) => {
                  const isSelected = selectedRun?.id === run.id;
                  return (
                    <tr
                      key={run.id}
                      onClick={() => setSelectedRunId(run.id)}
                      className={`h-10 cursor-pointer transition-colors ${
                        isSelected ? "bg-blue-50/70" : "hover:bg-slate-50"
                      }`}
                    >
                      <td className="py-2 pr-4 font-medium text-slate-900">
                        <button
                          type="button"
                          onClick={() => setSelectedRunId(run.id)}
                          className="text-left font-medium hover:underline focus-visible:outline-2 focus-visible:outline-blue-600"
                        >
                          {run.fileName}
                        </button>
                        <span className="ml-2 font-mono text-slate-400 tabular-nums">
                          {formatBytes(run.fileSizeBytes)}
                        </span>
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {run.status === "success" ? (
                          <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                            Succeeded
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 font-medium text-red-700">
                            <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                            Failed
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                        {run.dryRun ? "Verify Only" : "Cloudflare"}
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-500 tabular-nums whitespace-nowrap">
                        {formatTimestamp(run.createdAt)}
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-700 text-right tabular-nums">
                        {run.manifest.length}
                      </td>
                      <td className="py-2 pl-3 font-mono text-slate-700 text-right tabular-nums whitespace-nowrap">
                        {formatDuration(run.durationMs)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selectedRun && (
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-3 border-b border-slate-200">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Run Detail · {selectedRun.fileName}
              </h2>
              <p className="text-xs text-slate-500 tabular-nums">
                {formatTimestamp(selectedRun.createdAt)} · {selectedRun.attemptsUsed} build attempt(s) · {selectedRun.patches.length} patch set(s)
              </p>
            </div>
            {selectedRun.url && (
              <a
                href={selectedRun.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:text-blue-700 whitespace-nowrap shrink-0"
              >
                <span>{selectedRun.url}</span>
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            )}
          </div>

          {selectedRun.error && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-900">
              {selectedRun.error}
            </div>
          )}

          <div className="bg-slate-950 text-slate-200 font-mono text-xs p-4 rounded-lg max-h-64 overflow-y-auto">
            <pre className="whitespace-pre-wrap break-words">
              {selectedRun.logs.join("\n") || "No logs recorded."}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
