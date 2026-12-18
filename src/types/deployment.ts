export type PipelineStage =
  | "idle"
  | "extracting"
  | "analyzing"
  | "building"
  | "healing"
  | "uploading"
  | "verified"
  | "failed";

export interface DeploymentPlan {
  isStatic: boolean;
  installCommand: string;
  buildCommand: string;
  outputDir: string;
  needsSpaRedirect: boolean;
}

export interface PatchRecord {
  attempt: number;
  diagnosis: string;
  files: string[];
}

export interface ManifestEntry {
  path: string;
  hash: string;
  contentType: string;
  sizeBytes: number;
}

export interface DeploymentRun {
  id: string;
  fileName: string;
  fileSizeBytes: number;
  createdAt: string;
  status: "success" | "failed";
  dryRun: boolean;
  url: string | null;
  error: string | null;
  durationMs: number;
  attemptsUsed: number;
  plan: DeploymentPlan | null;
  patches: PatchRecord[];
  manifest: ManifestEntry[];
  logs: string[];
}

export interface ServerConfigStatus {
  geminiConfigured: boolean;
  cloudflareConfigured: boolean;
  cloudflareProjectName: string | null;
}

export type ActiveNavView = "deploy" | "history" | "api";
