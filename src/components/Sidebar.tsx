import {
  CheckCircle2,
  AlertTriangle,
  History,
  Rocket,
  Terminal,
} from "lucide-react";
import type { ActiveNavView, ServerConfigStatus } from "../types/deployment";

interface SidebarProps {
  activeView: ActiveNavView;
  onSelectView: (view: ActiveNavView) => void;
  configStatus: ServerConfigStatus | null;
  historyCount: number;
}

const NAV_ITEMS: Array<{
  id: ActiveNavView;
  label: string;
  icon: typeof Rocket;
}> = [
  { id: "deploy", label: "New Deployment", icon: Rocket },
  { id: "history", label: "Run History", icon: History },
  { id: "api", label: "API Reference", icon: Terminal },
];

export function Sidebar({
  activeView,
  onSelectView,
  configStatus,
  historyCount,
}: SidebarProps) {
  return (
    <aside className="w-full md:w-60 shrink-0 bg-white border-b md:border-b-0 md:border-r border-slate-200 flex flex-col justify-between md:sticky md:top-0 md:h-screen">
      <div>
        <div className="h-16 px-5 flex items-center border-b border-slate-200">
          <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            DeployEngine
          </span>
        </div>

        <nav aria-label="Primary navigation" className="p-3 flex md:flex-col gap-1 overflow-x-auto">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectView(item.id)}
                aria-current={isActive ? "page" : undefined}
                className={`flex items-center justify-between gap-3 px-3 py-2.5 min-h-[44px] rounded-lg text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                  isActive
                    ? "bg-slate-900 text-white"
                    : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                </span>
                {item.id === "history" && historyCount > 0 && (
                  <span
                    className={`text-xs font-mono tabular-nums ${
                      isActive ? "text-slate-300" : "text-slate-500"
                    }`}
                  >
                    {historyCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="hidden md:block p-4 border-t border-slate-200 space-y-2.5">
        <div className="text-xs font-semibold text-slate-500">
          Environment Readiness
        </div>
        <div className="space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-600">Gemini AI</span>
            {configStatus?.geminiConfigured ? (
              <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                Ready
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-medium text-amber-700">
                <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                Unset
              </span>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-600">Cloudflare Pages</span>
            {configStatus?.cloudflareConfigured ? (
              <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                Ready
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-medium text-slate-600">
                Verify Mode
              </span>
            )}
          </div>
          {configStatus?.cloudflareProjectName && (
            <div className="pt-1 border-t border-slate-100 text-slate-500 truncate">
              Project: <span className="font-mono text-slate-700">{configStatus.cloudflareProjectName}</span>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
