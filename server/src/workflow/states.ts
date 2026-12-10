// Workflow states of an issue up to gate 1 (spec section 4; plan 004, RQ-3). Each state except
// backlog has one factory:* label on GitHub; the label is the shared truth, the database a copy.

import { type FactoryLabel, LABELS } from '../github/labels.ts';

export const STATES = ['backlog', 'triage', 'needs_info', 'ready', 'rejected'] as const;
export type WorkflowState = (typeof STATES)[number];

/** Label that represents each state on GitHub (backlog = no state label). */
export const STATE_LABEL: Readonly<Record<WorkflowState, FactoryLabel | null>> = {
  backlog: null,
  triage: LABELS.triaged,
  needs_info: LABELS.needsInfo,
  ready: LABELS.ready,
  rejected: LABELS.rejected,
};

/**
 * Allowed transitions. triage = triaged and waiting for gate 1; ready and rejected come only from
 * a human at gate 1 (the callers enforce who); rejected is terminal and never closes the issue.
 */
const TRANSITIONS: Readonly<Record<WorkflowState, readonly WorkflowState[]>> = {
  backlog: ['triage', 'needs_info', 'rejected'],
  triage: ['needs_info', 'ready', 'rejected'],
  needs_info: ['triage', 'rejected'],
  ready: ['needs_info', 'rejected'],
  rejected: [],
};

export function canTransition(from: WorkflowState, to: WorkflowState): boolean {
  return TRANSITIONS[from].includes(to);
}

const LABEL_STATE = new Map<string, WorkflowState>(
  STATES.flatMap((s) => {
    const l = STATE_LABEL[s];
    return l ? [[l, s] as const] : [];
  }),
);

/** State labels are compared case-insensitively, like GitHub compares label names. */
export function stateLabelsOf(labels: readonly string[]): string[] {
  return labels.filter((l) => LABEL_STATE.has(l.toLowerCase()));
}

/** State shown by the labels of an issue; 'conflict' when it has more than one state label. */
export function stateFromLabels(labels: readonly string[]): WorkflowState | 'conflict' {
  const states = new Set(stateLabelsOf(labels).map((l) => LABEL_STATE.get(l.toLowerCase()) as WorkflowState));
  if (states.size > 1) return 'conflict';
  return states.values().next().value ?? 'backlog';
}

// Priority bands (plan 004, PR 3): one factory:pN label per issue, written only by the
// prioritization (setPriorityBand). Independent of the state.
export const BANDS = ['p0', 'p1', 'p2', 'p3'] as const;
export type Band = (typeof BANDS)[number];
export const BAND_LABEL: Readonly<Record<Band, FactoryLabel>> = { p0: LABELS.p0, p1: LABELS.p1, p2: LABELS.p2, p3: LABELS.p3 };
const BAND_LABELS = new Set<string>(Object.values(BAND_LABEL));

/** Band labels among the labels of an issue (compared case-insensitively, like GitHub). */
export function bandLabelsOf(labels: readonly string[]): string[] {
  return labels.filter((l) => BAND_LABELS.has(l.toLowerCase()));
}
