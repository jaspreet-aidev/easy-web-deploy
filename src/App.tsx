import { useEffect, useState } from "react";
import { Rocket } from "lucide-react";
import { Sidebar } from "./components/Sidebar";
import { DeployWorkspace } from "./components/DeployWorkspace";
import { HistoryView } from "./components/HistoryView";
import { ApiReferenceView } from "./components/ApiReferenceView";
import type {
  ActiveNavView,
  DeploymentPlan,
  DeploymentRun,
  ManifestEntry,
  PatchRecord,
  PipelineStage,
  ServerConfigStatus,
} from "./types/deployment";
import { parseSseChunkBuffer } from "./utils/deploymentFormatters";

const HISTORY_STORAGE_KEY = "deploy_engine_history_v1";
const MAX_HISTORY_ITEMS = 30;

function loadStoredHistory(): DeploymentRun[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [activeView, setActiveView] = useState<ActiveNavView>("deploy");
  const [configStatus, setConfigStatus] = useState<ServerConfigStatus | null>(null);
  const [history, setHistory] = useState<DeploymentRun[]>(() => loadStoredHistory());

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [deployMode, setDeployMode] = useState<"dryRun" | "cloudflare">("dryRun");
  const [isLoadingSample, setIsLoadingSample] = useState<string | null>(null);

  const [isRunning, setIsRunning] = useState(false);
  const [stage, setStage] = useState<PipelineStage>("idle");
  const [failedAtStage, setFailedAtStage] = useState<PipelineStage | null>(null);
  const [attemptInfo, setAttemptInfo] = useState<{
    attempt: number;
    maxAttempts: number;
  } | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [plan, setPlan] = useState<DeploymentPlan | null>(null);
  const [patches, setPatches] = useState<PatchRecord[]>([]);
  const [manifest, setManifest] = useState<ManifestEntry[]>([]);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastDurationMs, setLastDurationMs] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/config-status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ServerConfigStatus | null) => {
        if (cancelled || !data) return;
        setConfigStatus(data);
        if (data.cloudflareConfigured) {
          setDeployMode("cloudflare");
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(
        HISTORY_STORAGE_KEY,
        JSON.stringify(history.slice(0, MAX_HISTORY_ITEMS))
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [history]);

  const handleLoadSample = async (sampleId: "static-spa" | "broken-build") => {
    setIsLoadingSample(sampleId);
    setErrorMessage(null);
    try {
      const response = await fetch(`/api/samples/${sampleId}`);
      if (!response.ok) {
        throw new Error(`Failed to fetch sample archive (${response.status})`);
      }
      const blob = await response.blob();
      const filename =
        sampleId === "static-spa" ? "sample-static-spa.zip" : "sample-broken-build.zip";
      const file = new File([blob], filename, { type: "application/zip" });
      setSelectedFile(file);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to load sample archive.");
    } finally {
      setIsLoadingSample(null);
    }
  };

  const handleStartDeploy = async () => {
    if (!selectedFile || isRunning) return;

    const runStartedAt = Date.now();
    const runId = crypto.randomUUID ? crypto.randomUUID() : String(runStartedAt);
    const createdAt = new Date().toISOString();
    const currentDryRun = deployMode === "dryRun";

    setIsRunning(true);
    setStage("extracting");
    setFailedAtStage(null);
    setAttemptInfo(null);
    setLogs([]);
    setPlan(null);
    setPatches([]);
    setManifest([]);
    setResultUrl(null);
    setErrorMessage(null);
    setLastDurationMs(null);

    let lastStage: PipelineStage = "extracting";

    let collectedLogs: string[] = [];
    let collectedPlan: DeploymentPlan | null = null;
    let collectedPatches: PatchRecord[] = [];
    let collectedManifest: ManifestEntry[] = [];
    let attemptsUsed = 0;

    try {
      const formData = new FormData();
      formData.append("dryRun", String(currentDryRun));
      formData.append("file", selectedFile);

      const response = await fetch("/api/deploy", {
        method: "POST",
        body: formData,
      });

      if (!response.ok || !response.body) {
        const errorJson = await response.json().catch(() => null);
        throw new Error(errorJson?.error || `Deployment request failed (${response.status})`);
      }

      interface CompleteEventPayload {
        url: string | null;
        durationMs: number;
        attemptsUsed: number;
        plan: DeploymentPlan;
        patches: PatchRecord[];
        manifest: ManifestEntry[];
        logs: string[];
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let completedPayload: CompleteEventPayload | null = null;
      let streamError: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { messages, remainder } = parseSseChunkBuffer(buffer);
        buffer = remainder;

        for (const msg of messages) {
          const payload = msg.data as Record<string, unknown>;
          if (msg.event === "stage" && typeof payload?.stage === "string") {
            const nextStage = payload.stage as PipelineStage;
            lastStage = nextStage;
            setStage(nextStage);
            if (typeof payload.attempt === "number" && typeof payload.maxAttempts === "number") {
              attemptsUsed = payload.attempt;
              setAttemptInfo({
                attempt: payload.attempt,
                maxAttempts: payload.maxAttempts,
              });
            }
          } else if (msg.event === "log" && typeof payload?.line === "string") {
            collectedLogs = [...collectedLogs, payload.line];
            setLogs(collectedLogs);
          } else if (msg.event === "analysis" && payload?.plan) {
            collectedPlan = payload.plan as DeploymentPlan;
            setPlan(collectedPlan);
          } else if (msg.event === "patch" && Array.isArray(payload?.files)) {
            const record: PatchRecord = {
              attempt: Number(payload.attempt || 1),
              diagnosis: String(payload.diagnosis || ""),
              files: payload.files as string[],
            };
            collectedPatches = [...collectedPatches, record];
            setPatches(collectedPatches);
          } else if (msg.event === "manifest" && Array.isArray(payload?.manifest)) {
            collectedManifest = payload.manifest as ManifestEntry[];
            setManifest(collectedManifest);
          } else if (msg.event === "complete") {
            completedPayload = msg.data as CompleteEventPayload;
          } else if (msg.event === "pipeline_error") {
            streamError = String(payload?.error || "Deployment failed.");
            if (Array.isArray(payload?.logs)) {
              collectedLogs = payload.logs as string[];
              setLogs(collectedLogs);
            }
          }
        }
      }

      if (streamError) {
        throw new Error(streamError);
      }

      const finalDuration = completedPayload?.durationMs ?? Date.now() - runStartedAt;
      const finalUrl = completedPayload?.url ?? null;
      const finalManifest = completedPayload?.manifest ?? collectedManifest;
      const finalPlan = completedPayload?.plan ?? collectedPlan;
      const finalPatches = completedPayload?.patches ?? collectedPatches;
      const finalLogs = completedPayload?.logs ?? collectedLogs;

      setStage(currentDryRun ? "verified" : "uploading");
      setResultUrl(finalUrl);
      setLastDurationMs(finalDuration);
      setManifest(finalManifest);
      setPlan(finalPlan);
      setPatches(finalPatches);
      setLogs(finalLogs);

      const newRun: DeploymentRun = {
        id: runId,
        fileName: selectedFile.name,
        fileSizeBytes: selectedFile.size,
        createdAt,
        status: "success",
        dryRun: currentDryRun,
        url: finalUrl,
        error: null,
        durationMs: finalDuration,
        attemptsUsed: completedPayload?.attemptsUsed ?? attemptsUsed,
        plan: finalPlan,
        patches: finalPatches,
        manifest: finalManifest,
        logs: finalLogs,
      };
      setHistory((prev) => [newRun, ...prev].slice(0, MAX_HISTORY_ITEMS));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unexpected deployment error.";
      setFailedAtStage(lastStage);
      setStage("failed");
      setErrorMessage(msg);
      const durationMs = Date.now() - runStartedAt;
      setLastDurationMs(durationMs);

      const failedRun: DeploymentRun = {
        id: runId,
        fileName: selectedFile.name,
        fileSizeBytes: selectedFile.size,
        createdAt,
        status: "failed",
        dryRun: currentDryRun,
        url: null,
        error: msg,
        durationMs,
        attemptsUsed,
        plan: collectedPlan,
        patches: collectedPatches,
        manifest: collectedManifest,
        logs: collectedLogs,
      };
      setHistory((prev) => [failedRun, ...prev].slice(0, MAX_HISTORY_ITEMS));
    } finally {
      setIsRunning(false);
    }
  };

  const viewTitle =
    activeView === "deploy"
      ? "New Deployment"
      : activeView === "history"
      ? "Run History"
      : "API Reference";

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col md:flex-row">
      <Sidebar
        activeView={activeView}
        onSelectView={setActiveView}
        configStatus={configStatus}
        historyCount={history.length}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 px-6 bg-white border-b border-slate-200 flex items-center justify-between gap-8">
          <div className="flex items-center gap-2 text-sm min-w-0">
            <span className="text-slate-500 whitespace-nowrap shrink-0">DeployEngine</span>
            <span className="text-slate-300" aria-hidden="true">
              /
            </span>
            <span className="font-semibold text-slate-900 truncate">{viewTitle}</span>
          </div>

          <div className="shrink-0">
            {activeView === "deploy" ? (
              <button
                type="button"
                onClick={() => setActiveView("history")}
                className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-lg border border-slate-200 bg-white text-slate-800 text-xs font-semibold hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                View Run History
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setActiveView("deploy")}
                className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Rocket className="w-3.5 h-3.5" aria-hidden="true" />
                New Deployment
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-6 max-w-[1200px] w-full mx-auto">
          {activeView === "deploy" && (
            <DeployWorkspace
              selectedFile={selectedFile}
              onSelectFile={setSelectedFile}
              deployMode={deployMode}
              onChangeDeployMode={setDeployMode}
              isRunning={isRunning}
              stage={stage}
              failedAtStage={failedAtStage}
              attemptInfo={attemptInfo}
              logs={logs}
              plan={plan}
              patches={patches}
              manifest={manifest}
              resultUrl={resultUrl}
              errorMessage={errorMessage}
              lastDurationMs={lastDurationMs}
              configStatus={configStatus}
              onStartDeploy={handleStartDeploy}
              onLoadSample={handleLoadSample}
              isLoadingSample={isLoadingSample}
            />
          )}

          {activeView === "history" && (
            <HistoryView
              runs={history}
              onClearHistory={() => setHistory([])}
              onGoToDeploy={() => setActiveView("deploy")}
            />
          )}

          {activeView === "api" && <ApiReferenceView />}
        </main>
      </div>
    </div>
  );
}
