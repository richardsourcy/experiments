import { studyResults } from "@/lib/results";
import { SessionReview } from "@/components/session-review";

export const dynamic = "force-dynamic";

export default async function ResultsPage() {
  let rows: Awaited<ReturnType<typeof studyResults>>["rows"] = [];
  let sessions: Awaited<ReturnType<typeof studyResults>>["sessions"] = [];
  let transitions = 0;
  let error = "";
  try { ({ rows, transitions, sessions } = await studyResults()); } catch (cause) { error = cause instanceof Error ? cause.message : "Results are not configured."; }
  return (
    <main className="results-page">
      <section className="results-shell">
        <p className="eyebrow">Sourcy routing study</p>
        <h1>Study results</h1>
        <p className="subtle">Aggregate response reliability and latency across all recorded participants.</p>
        {error ? <p className="results-error">{error}</p> : (
          <>
            <div className="results-card">
              <table><thead><tr><th>Model</th><th>Responses</th><th>p50</th><th>p95</th><th>p99</th><th>Failure rate</th></tr></thead>
                <tbody>{rows.length ? rows.map((row) => <tr key={row.model}><td>{row.model}</td><td>{row.responses}</td><td>{row.p50}</td><td>{row.p95}</td><td>{row.p99}</td><td>{row.failureRate}</td></tr>) : <tr><td colSpan={6} className="empty-state">No responses recorded yet.</td></tr>}</tbody>
              </table>
            </div>
            <p className="results-footer">Topic transitions observed: <strong>{transitions}</strong></p>
            <SessionReview sessions={sessions} />
          </>
        )}
      </section>
    </main>
  );
}
