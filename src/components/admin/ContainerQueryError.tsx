import { ArrowUpRight, Pencil, RefreshCw, Search } from 'lucide-react';

interface ContainerQueryErrorProps {
  id: string;
  port: 'Northport' | 'Westport';
  containerNumber: string;
  message: string;
  hasResults: boolean;
  disabled: boolean;
  onRetry: () => void;
  onEdit: () => void;
}

export function ContainerQueryError({ id, port, containerNumber, message, hasResults, disabled, onRetry, onEdit }: ContainerQueryErrorProps) {
  return <section role="alert" aria-labelledby={`${id}-title`} className="rounded-xl border border-slate-200 bg-white px-4 py-5 shadow-sm sm:p-6">
    <div className="mx-auto flex max-w-xl flex-col items-start gap-3 sm:flex-row sm:gap-4">
      <div aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-50 text-sky-700">
        <Search className="container-query-float h-5 w-5" />
      </div>
      <div className="min-w-0 flex-1">
        <h3 id={`${id}-title`} className="text-base font-semibold text-slate-900">{port} search couldn’t finish</h3>
        <p id={id} className="mt-1 text-sm leading-relaxed text-slate-600">
          We couldn’t load movement records for <strong className="font-semibold text-slate-900">{containerNumber}</strong>.
        </p>
        {hasResults && <p className="mt-2 text-sm text-sky-800">The last successful query is still shown below.</p>}
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" disabled={disabled} onClick={onRetry} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-sky-700 px-3.5 py-2 text-sm font-semibold text-white hover:bg-sky-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">
            <RefreshCw aria-hidden="true" className="h-4 w-4" />Try again
          </button>
          <button type="button" disabled={disabled} onClick={onEdit} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">
            <Pencil aria-hidden="true" className="h-4 w-4" />Edit container number
          </button>
        </div>
        {port === 'Northport' && <a href="https://apps.northport.com.my/e-NP2/index.php" target="_blank" rel="noopener noreferrer" className="mt-3 inline-flex min-h-8 items-center gap-1.5 rounded text-sm font-medium text-sky-800 underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">
          Open Northport’s public enquiry <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" /><span className="sr-only"> (opens in a new tab)</span>
        </a>}
        <details className="mt-2 text-xs text-slate-600">
          <summary className="w-fit cursor-pointer rounded py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">Technical details</summary>
          <p className="mt-1 break-words rounded-lg bg-slate-50 p-3 leading-relaxed">{message}</p>
        </details>
      </div>
    </div>
  </section>;
}
