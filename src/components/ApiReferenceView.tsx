import { useState } from "react";
import { Check, Copy } from "lucide-react";

const CURL_EXAMPLE = `curl -X POST http://localhost:3000/deploy \\
  -F "file=@./dist-project.zip"`;

const RESPONSE_EXAMPLE = `{
  "success": true,
  "url": "https://a1b2c3d4.my-project.pages.dev",
  "logs": [
    "[2026-12-17T19:00:00.000Z] Extracting \\"dist-project.zip\\" into /tmp/deploy-... ",
    "[2026-12-17T19:00:01.000Z] Analyzing project structure with gemini-2.5-flash...",
    "[2026-12-17T19:00:04.000Z] Cloudflare Pages deployment live at https://a1b2c3d4.my-project.pages.dev"
  ]
}`;

const ENV_VARS = [
  {
    name: "GEMINI_API_KEY",
    required: "Always",
    description: "Server-side Gemini API key used for project analysis and autonomous build patches.",
  },
  {
    name: "CLOUDFLARE_ACCOUNT_ID",
    required: "Live Deploy",
    description: "Cloudflare Account ID owning the target Pages project.",
  },
  {
    name: "CLOUDFLARE_API_TOKEN",
    required: "Live Deploy",
    description: "Cloudflare API token with Cloudflare Pages Edit permissions.",
  },
  {
    name: "CLOUDFLARE_PROJECT_NAME",
    required: "Live Deploy",
    description: "Target Cloudflare Pages project name receiving Direct Upload manifests.",
  },
  {
    name: "PORT",
    required: "Optional",
    description: "HTTP port for Express (defaults to 3000).",
  },
];

export function ApiReferenceView() {
  const [copiedCurl, setCopiedCurl] = useState(false);

  const handleCopyCurl = async () => {
    try {
      await navigator.clipboard.writeText(CURL_EXAMPLE);
      setCopiedCurl(true);
      setTimeout(() => setCopiedCurl(false), 1800);
    } catch {
      setCopiedCurl(false);
    }
  };

  return (
    <div className="space-y-6">
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-slate-900">
              REST Endpoint &amp; CLI Integration
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Invoke the autonomous deployment engine directly from CI scripts via{" "}
              <code className="text-xs font-mono bg-slate-100 px-1.5 py-0.5 rounded">
                POST /deploy
              </code>{" "}
              or stream real-time SSE events via{" "}
              <code className="text-xs font-mono bg-slate-100 px-1.5 py-0.5 rounded">
                POST /api/deploy
              </code>
              .
            </p>
          </div>
          <button
            type="button"
            onClick={handleCopyCurl}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 self-start"
          >
            {copiedCurl ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                Copied Command
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                Copy cURL
              </>
            )}
          </button>
        </div>

        <pre className="bg-slate-950 text-slate-100 font-mono text-xs p-4 rounded-lg overflow-x-auto">
          {CURL_EXAMPLE}
        </pre>

        <div className="space-y-2 pt-2">
          <h2 className="text-xs font-semibold text-slate-700">JSON Response Schema</h2>
          <pre className="bg-slate-950 text-slate-200 font-mono text-xs p-4 rounded-lg overflow-x-auto">
            {RESPONSE_EXAMPLE}
          </pre>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Required Server Environment Variables
          </h2>
          <p className="mt-1 text-xs text-slate-600">
            Configure these secrets on the server environment (Settings &gt; Secrets or{" "}
            <code className="font-mono">.env</code>).
          </p>
        </div>

        <div className="overflow-x-auto border-t border-slate-200">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2.5 pr-4 font-medium">Variable</th>
                <th className="py-2.5 px-3 font-medium">Scope</th>
                <th className="py-2.5 pl-3 font-medium">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {ENV_VARS.map((item) => (
                <tr key={item.name} className="h-10">
                  <td className="py-2.5 pr-4 font-mono font-medium text-slate-900 whitespace-nowrap">
                    {item.name}
                  </td>
                  <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">
                    {item.required}
                  </td>
                  <td className="py-2.5 pl-3 text-slate-700">{item.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
