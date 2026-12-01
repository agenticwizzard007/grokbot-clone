import type { AgentSetupView, Row } from '@shared/types';

export interface SetupCorrection {
  id: string;
  text: string;
  answer: string;
  receipt?: { generation: number; seq: number };
}

export const setupCorrectionKey = (userId: string | undefined, coordinatorId: string, generation: number, botId: string) =>
  `swarm.setupCorrections:${JSON.stringify([userId, coordinatorId, generation, botId])}`;

/** Like chat submissions, corrections survive navigation and reloads in this tab. */
export function readSetupCorrections(key: string): SetupCorrection[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value.filter(item => item && typeof item.id === 'string' && typeof item.text === 'string' && typeof item.answer === 'string' &&
      (!item.receipt || Number.isInteger(item.receipt.generation) && Number.isInteger(item.receipt.seq))) : [];
  } catch { return []; }
}

export function saveSetupCorrections(key: string, corrections: SetupCorrection[]) {
  try { sessionStorage.setItem(key, JSON.stringify(corrections)); }
  catch { throw new Error('Unable to save your changes for retry. Enable browser storage and try again.'); }
}

export function prepareSetupCorrection(key: string, answer: string, name: string) {
  const saved = readSetupCorrections(key);
  const existing = saved.find(item => !item.receipt && item.answer === answer);
  if (existing) return existing;
  const correction = { id: crypto.randomUUID(), answer, text: `For ${name}’s agent setup:\n\n${answer}` };
  // Persist the identity before sending, including when the receipt may be lost.
  saveSetupCorrections(key, [...saved, correction]);
  return correction;
}

export function acknowledgeSetupCorrection(key: string, id: string, row: Row) {
  const saved = readSetupCorrections(key).map(item => item.id === id ? { ...item, receipt: { generation: row.generation, seq: row.seq } } : item);
  saveSetupCorrections(key, saved);
  return saved;
}

/** A rename or metadata revision does not establish that an answer shaped this plan. */
export function outstandingSetupCorrections(corrections: SetupCorrection[], setup: AgentSetupView, coordinatorId: string) {
  return corrections.filter(item => !item.receipt || !setup.manifest.source?.sourceRefs?.some(ref =>
    ref.botId === coordinatorId && ref.generation === item.receipt!.generation && ref.seq === item.receipt!.seq));
}
