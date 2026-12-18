import { useRef, useState, useEffect } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileArchive,
  FolderOpen,
  Loader2,
  Play,
  RefreshCw,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import type {
  DeploymentPlan,
  ManifestEntry,
  PatchRecord,
  PipelineStage,
  ServerConfigStatus,
} from "../types/deployment";
import {
  formatBytes,
  formatDuration,
  summarizeManifest,
} from "../utils/deploymentFormatters";

interface DeployWorkspaceProps {
  selectedFile: File | null;
  onSelectFile: (file: File | null) => void;
  deployMode: "dryRun" | "cloudflare";
  onChangeDeployMode: (mode: "dryRun" | "cloudflare") => void;
  isRunning: boolean;
  stage: PipelineStage;
  failedAtStage: PipelineStage | null;
  attemptInfo: { attempt: number; maxAttempts: number } | null;
  logs: string[];
  plan: DeploymentPlan | null;
  patches: PatchRecord[];
  manifest: ManifestEntry[];
  resultUrl: string | null;
  errorMessage: string | null;
  lastDurationMs: number | null;
  configStatus: ServerConfigStatus | null;
  onStartDeploy: () => void;
  onLoadSample: (sampleId: "static-spa" | "broken-build") => void;
  isLoadingSample: string | null;
}

const PIPELINE_STEPS: Array<{ id: PipelineStage; label: string }> = [
  { id: "extracting", label: "Extract Zip" },
  { id: "analyzing", label: "Gemini Analysis" },
  { id: "building", label: "Build & Auto-Heal" },
  { id: "uploading", label: "Deploy & Manifest" },
];

function getStepState(
  stepId: PipelineStage,
  currentStage: PipelineStage,
  failedAtStage: PipelineStage | null
): "pending" | "active" | "done" | "healing" | "error" {
  const order: PipelineStage[] = ["extracting", "analyzing", "building", "uploading"];
  const normalize = (s: PipelineStage) =>
    s === "healing" ? "building" : s === "verified" ? "uploading" : s;

  if (currentStage === "idle") return "pending";

  const stepIndex = order.indexOf(stepId);

  if (currentStage === "failed") {
    const failedNorm = normalize(failedAtStage || "extracting");
    const failedIndex = Math.max(0, order.indexOf(failedNorm));
    if (stepIndex < failedIndex) return "done";
    if (stepIndex === failedIndex) return "error";
    return "pending";
  }

  const mappedCurrent = normalize(currentStage);
  const currentIndex = order.indexOf(mappedCurrent);

  if (currentStage === "verified") return "done";
  if (stepId === "building" && currentStage === "healing") return "healing";
  if (stepIndex < currentIndex) return "done";
  if (stepIndex === currentIndex) return "active";
  return "pending";
}

export function DeployWorkspace({
  selectedFile,
  onSelectFile,
  deployMode,
  onChangeDeployMode,
  isRunning,
  stage,
  failedAtStage,
  attemptInfo,
  logs,
  plan,
  patches,
  manifest,
  resultUrl,
  errorMessage,
  lastDurationMs,
  configStatus,
  onStartDeploy,
  onLoadSample,
  isLoadingSample,
}: DeployWorkspaceProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const logContainerRef = useRef<HTMLDivElement | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"analysis" | "manifest">("analysis");
  const [copiedLogs, setCopiedLogs] = useState(false);

  useEffect(() => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [logs]);

  const handleFileChange = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    onSelectFile(files[0]);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    if (isRunning) return;
    handleFileChange(event.dataTransfer.files);
  };

  const handleCopyLogs = async () => {
    if (logs.length === 0) return;
    try {
      await navigator.clipboard.writeText(logs.join("\n"));
      setCopiedLogs(true);
      setTimeout(() => setCopiedLogs(false), 1800);
    } catch {
      setCopiedLogs(false);
    }
  };

  const manifestSummary = summarizeManifest(manifest);
  const isDone = !isRunning && (Boolean(resultUrl) || stage === "verified") && !errorMessage;

  return (
    <div className="space-y-6">
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">
              Archive Build &amp; Deployment Pipeline
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Upload any frontend project archive to analyze dependencies with Gemini AI, auto-repair build failures, and prepare Cloudflare Pages deployments.
            </p>
          </div>

          <div
            role="group"
            aria-label="Deployment target mode"
            className="inline-flex items-center p-1 bg-slate-100 rounded-lg self-start shrink-0"
          >
            <button
              type="button"
              disabled={isRunning}
              onClick={() => onChangeDeployMode("dryRun")}
              className={`px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600 ${
                deployMode === "dryRun"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              } disabled:opacity-50`}
            >
              Build &amp; Verify
            </button>
            <button
              type="button"
              disabled={isRunning}
              onClick={() => onChangeDeployMode("cloudflare")}
              className={`px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600 ${
                deployMode === "cloudflare"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              } disabled:opacity-50`}
            >
              Cloudflare Pages
            </button>
          </div>
        </div>

        {deployMode === "cloudflare" && configStatus && !configStatus.cloudflareConfigured && (
          <div className="flex items-start gap-2.5 p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-900">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span>
              Cloudflare Pages environment variables are not configured on this server yet. Switch to{" "}
              <button
                type="button"
                onClick={() => onChangeDeployMode("dryRun")}
                className="font-semibold underline underline-offset-2 hover:text-amber-950"
              >
                Build &amp; Verify
              </button>{" "}
              to test extraction, Gemini analysis, auto-healing, and BLAKE3 manifest generation without live hosting credentials.
            </span>
          </div>
        )}

        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!isRunning) setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={handleDrop}
          className={`border border-dashed rounded-xl p-6 transition-colors ${
            isDragOver
              ? "border-blue-600 bg-blue-50/50"
              : "border-slate-300 bg-slate-50/70"
          }`}
        >
          <input
            ref={fileInputRef}
            id="zip-upload-input"
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            className="sr-only"
            disabled={isRunning}
            onChange={(e) => {
              handleFileChange(e.target.files);
              e.target.value = "";
            }}
          />

          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
            <div className="flex items-start gap-3.5">
              <div className="w-10 h-10 rounded-lg bg-white border border-slate-200 flex items-center justify-center shrink-0">
                <FileArchive className="w-5 h-5 text-slate-700" aria-hidden="true" />
              </div>
              <div>
                {selectedFile ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900">
                        {selectedFile.name}
                      </span>
                      <span className="text-slate-400" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-xs font-mono tabular-nums text-slate-600">
                        {formatBytes(selectedFile.size)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-600">
                      Ready to extract into an isolated workspace (node_modules and .git are ignored automatically).
                    </p>
                  </>
                ) : (
                  <>
                    <div className="text-sm font-semibold text-slate-900">
                      Drop a frontend project .zip archive here
                    </div>
                    <p className="mt-0.5 text-xs text-slate-600">
                      Supports React, Vite, Next.js static export, or plain HTML/CSS/JS up to 100 MB.
                    </p>
                  </>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              {selectedFile && !isRunning && (
                <button
                  type="button"
                  onClick={() => onSelectFile(null)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                  Clear
                </button>
              )}
              <button
                type="button"
                disabled={isRunning}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-900 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <FolderOpen className="w-4 h-4" aria-hidden="true" />
                Choose .zip File
              </button>
              <button
                type="button"
                disabled={!selectedFile || isRunning}
                onClick={onStartDeploy}
                className="inline-flex items-center gap-2 px-5 py-2 min-h-[40px] rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isRunning ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    Running Pipeline
                  </>
                ) : (
                  <>
                    <Play className="w-4 h-4" aria-hidden="true" />
                    Run Deployment
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="mt-4 pt-4 border-t border-slate-200/80 flex flex-wrap items-center gap-3 text-xs">
            <span className="text-slate-500 font-medium">Sample archives:</span>
            <button
              type="button"
              disabled={isRunning || isLoadingSample !== null}
              onClick={() => onLoadSample("static-spa")}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-md border border-slate-200 bg-white text-slate-700 hover:text-slate-900 hover:border-slate-300 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {isLoadingSample === "static-spa" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              Static SPA Site
            </button>
            <button
              type="button"
              disabled={isRunning || isLoadingSample !== null}
              onClick={() => onLoadSample("broken-build")}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-md border border-slate-200 bg-white text-slate-700 hover:text-slate-900 hover:border-slate-300 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {isLoadingSample === "broken-build" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Wrench className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              Broken Build (Auto-Heal Demo)
            </button>
          </div>
        </div>

        <div className="pt-2 border-t border-slate-200">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {PIPELINE_STEPS.map((step, index) => {
              const state = getStepState(step.id, stage, failedAtStage);
              return (
                <div
                  key={step.id}
                  className="flex items-center gap-2.5 py-2 px-3 rounded-lg bg-slate-50 border border-slate-200/80"
                >
                  {state === "done" ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                  ) : state === "active" ? (
                    <Loader2 className="w-4 h-4 text-blue-600 animate-spin shrink-0" aria-hidden="true" />
                  ) : state === "healing" ? (
                    <RefreshCw className="w-4 h-4 text-amber-600 animate-spin shrink-0" aria-hidden="true" />
                  ) : state === "error" ? (
                    <AlertCircle className="w-4 h-4 text-red-600 shrink-0" aria-hidden="true" />
                  ) : (
                    <span className="w-4 h-4 text-xs font-mono tabular-nums text-slate-400 flex items-center justify-center shrink-0">
                      {index + 1}
                    </span>
                  )}
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900 truncate">
                      {step.label}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {state === "healing" && attemptInfo
                        ? `Auto-healing (${attemptInfo.attempt}/${attemptInfo.maxAttempts})`
                        : state === "active" && step.id === "building" && attemptInfo
                        ? `Attempt ${attemptInfo.attempt}/${attemptInfo.maxAttempts}`
                        : state === "done"
                        ? "Completed"
                        : state === "active"
                        ? "In progress"
                        : state === "error"
                        ? "Failed"
                        : "Waiting"}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-3 p-4 rounded-lg bg-red-50 border border-red-200 text-sm text-red-900"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 text-red-600 shrink-0" aria-hidden="true" />
            <div className="space-y-1">
              <div className="font-semibold">Deployment Failed</div>
              <div className="text-red-800">{errorMessage}</div>
            </div>
          </div>
        )}

        {isDone && (
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-950">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 mt-0.5 text-emerald-700 shrink-0" aria-hidden="true" />
              <div>
                <div className="font-semibold">
                  {resultUrl ? "Deployment Live on Cloudflare Pages" : "Build & Manifest Verified"}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-emerald-800 tabular-nums">
                  <span>{manifestSummary.fileCount} files</span>
                  <span aria-hidden="true">·</span>
                  <span>{formatBytes(manifestSummary.totalBytes)}</span>
                  {lastDurationMs !== null && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{formatDuration(lastDurationMs)}</span>
                    </>
                  )}
                  {manifestSummary.hasSpaRedirects && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>SPA _redirects injected</span>
                    </>
                  )}
                </div>
              </div>
            </div>
            {resultUrl && (
              <a
                href={resultUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-lg bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0"
              >
                <span>Open Live Site</span>
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            )}
          </div>
        )}
      </section>

      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-7 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Pipeline Logs</h2>
              <p className="text-xs text-slate-500 tabular-nums">
                {logs.length} {logs.length === 1 ? "line" : "lines"}
              </p>
            </div>
            <button
              type="button"
              disabled={logs.length === 0}
              onClick={handleCopyLogs}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-40"
            >
              {copiedLogs ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  Copy Logs
                </>
              )}
            </button>
          </div>
          <div
            ref={logContainerRef}
            data-testid="pipeline-logs"
            className="bg-slate-950 text-slate-200 font-mono text-xs leading-relaxed p-4 h-[300px] overflow-y-auto"
          >
            {logs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-slate-400 text-center px-4">
                Select a .zip archive or load a sample project, then run the pipeline to stream live build and deployment output.
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-words">{logs.join("\n")}</pre>
            )}
          </div>
        </div>

        <div className="xl:col-span-5 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between gap-4">
            <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => setInspectorTab("analysis")}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  inspectorTab === "analysis"
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Analysis &amp; Healing
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab("manifest")}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  inspectorTab === "manifest"
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Output Manifest ({manifest.length})
              </button>
            </div>
          </div>

          <div className="p-5 h-[300px] overflow-y-auto">
            {inspectorTab === "analysis" ? (
              !plan ? (
                <div className="h-full flex items-center justify-center text-xs text-slate-500 text-center px-4">
                  Gemini project detection and any auto-repair patches will appear here once analysis completes.
                </div>
              ) : (
                <div className="space-y-5">
                  <dl className="divide-y divide-slate-100 text-xs">
                    <div className="py-2.5 flex items-center justify-between gap-4">
                      <dt className="text-slate-500">Project Type</dt>
                      <dd className="font-medium text-slate-900">
                        {plan.isStatic ? "Static HTML/CSS/JS" : "Bundled Application"}
                      </dd>
                    </div>
                    <div className="py-2.5 flex items-center justify-between gap-4">
                      <dt className="text-slate-500">Install Command</dt>
                      <dd className="font-mono text-slate-900 text-right">
                        {plan.installCommand || "None"}
                      </dd>
                    </div>
                    <div className="py-2.5 flex items-center justify-between gap-4">
                      <dt className="text-slate-500">Build Command</dt>
                      <dd className="font-mono text-slate-900 text-right">
                        {plan.buildCommand || "None"}
                      </dd>
                    </div>
                    <div className="py-2.5 flex items-center justify-between gap-4">
                      <dt className="text-slate-500">Output Directory</dt>
                      <dd className="font-mono text-slate-900">{plan.outputDir}</dd>
                    </div>
                    <div className="py-2.5 flex items-center justify-between gap-4">
                      <dt className="text-slate-500">SPA Fallback Redirect</dt>
                      <dd className="font-medium text-slate-900">
                        {plan.needsSpaRedirect ? "Enabled (_redirects)" : "Not required"}
                      </dd>
                    </div>
                  </dl>

                  {patches.length > 0 && (
                    <div className="pt-4 border-t border-slate-200 space-y-3">
                      <h3 className="text-xs font-semibold text-slate-900">
                        Auto-Heal Patches Applied ({patches.length})
                      </h3>
                      <div className="space-y-3">
                        {patches.map((patch) => (
                          <div
                            key={`${patch.attempt}-${patch.files.join(",")}`}
                            className="p-3 rounded-lg bg-amber-50/70 border border-amber-200/80 text-xs space-y-1.5"
                          >
                            <div className="font-semibold text-amber-950">
                              Attempt {patch.attempt} Repair
                            </div>
                            <p className="text-amber-900 leading-relaxed">{patch.diagnosis}</p>
                            <div className="font-mono text-[11px] text-amber-800">
                              Patched: {patch.files.join(", ")}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )
            ) : manifest.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-500 text-center px-4">
                The BLAKE3 asset manifest will appear here after the build output directory is verified.
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3 font-medium">Asset Path</th>
                    <th className="py-2 px-2 font-medium">BLAKE3</th>
                    <th className="py-2 pl-2 font-medium text-right">Size</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {manifest.map((entry) => (
                    <tr key={entry.path} className="h-9 hover:bg-slate-50">
                      <td className="py-2 pr-3 font-mono text-slate-900 truncate max-w-[160px]" title={entry.path}>
                        {entry.path}
                      </td>
                      <td className="py-2 px-2 font-mono text-slate-500 tabular-nums">
                        {entry.hash.slice(0, 12)}
                      </td>
                      <td className="py-2 pl-2 font-mono text-slate-700 text-right tabular-nums whitespace-nowrap">
                        {formatBytes(entry.sizeBytes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
