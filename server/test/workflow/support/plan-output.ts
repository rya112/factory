// A complete output of the `plan` task, for tests (plan 005).

import type { PlanOutput } from '../../../src/workflow/plan-document.ts';

export function planOutput(over: Partial<PlanOutput> = {}): PlanOutput {
  return {
    status: 'plan',
    summary: 'Add CSV export to the report page.',
    currentState: '',
    alternatives: [{ name: 'Stream rows', pros: 'Low memory', cons: 'More code' }],
    decision: { choice: 'Stream rows', reason: 'Reports can be large.', adrRecommended: false },
    requirements: [
      { id: 'RQ-1', text: 'The report page offers a CSV download.' },
      { id: 'RQ-2', text: 'Rows are streamed, never buffered whole.' },
    ],
    risks: [{ risk: 'Encoding of names', mitigation: 'UTF-8 with BOM' }],
    security: 'Only users who can see the report can export it.',
    tests: [
      { requirement: 'RQ-1', how: 'Integration test of the download.' },
      { requirement: 'RQ-2', how: 'Memory stays flat with 1e6 rows.' },
    ],
    acceptance: ['A CSV with all visible columns is downloaded.'],
    rollback: 'Revert the PR; no data changes.',
    sketch: { included: true, reason: 'Shows the flow.', kind: 'mermaid', content: 'flowchart LR\n  A[Page] --> B[Export]' },
    files: ['src/report/export.ts', 'src/report/page.tsx'],
    cannotPlanReason: '',
    ...over,
  };
}
