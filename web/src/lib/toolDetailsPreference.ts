import { useEffect } from 'react';
import { create } from 'zustand';
import { api } from './api';
import { useStore } from '../store';

interface PreferenceState { accountId?: string; on: boolean; loaded: boolean; busy: boolean; error: string }
export const useToolDetailsPreference = create<PreferenceState>(() => ({ on: false, loaded: false, busy: false, error: '' }));
let epoch = 0;
let watchingAccount = false;

export async function loadToolDetailsPreference(accountId?: string, force = false) {
  // Subscribe after module initialization, since the shell and main store share imports.
  if (!watchingAccount) {
    watchingAccount = true;
    useStore.subscribe((state, previous) => {
      if (state.user?.id === previous.user?.id) return;
      epoch++;
      useToolDetailsPreference.setState({ accountId: undefined, on: false, loaded: false, busy: false, error: '' });
    });
  }
  const state = useToolDetailsPreference.getState();
  if (!force && state.accountId === accountId && (state.loaded || state.busy)) return;
  const request = ++epoch;
  useToolDetailsPreference.setState({ accountId, on: false, loaded: false, busy: !!accountId, error: '' });
  if (!accountId) return;
  try {
    const preferences = await api.preferences();
    if (request === epoch && useStore.getState().user?.id === accountId) useToolDetailsPreference.setState({ on: !!preferences.showFullToolDetails, loaded: true, busy: false });
  } catch {
    if (request === epoch) useToolDetailsPreference.setState({ busy: false, error: 'Could not load this setting.' });
  }
}

export async function saveToolDetailsPreference(on: boolean) {
  const accountId = useStore.getState().user?.id;
  if (!accountId || useToolDetailsPreference.getState().busy) return;
  const request = ++epoch;
  useToolDetailsPreference.setState({ busy: true, error: '' });
  try {
    const saved = await api.updatePreferences({ showFullToolDetails: on });
    if (request === epoch && useStore.getState().user?.id === accountId) useToolDetailsPreference.setState({ accountId, on: saved.showFullToolDetails, loaded: true, busy: false });
  } catch {
    if (request === epoch) useToolDetailsPreference.setState({ busy: false, error: 'Could not save this setting. Try again.' });
  }
}

export function useFullToolDetails() {
  const accountId = useStore(s => s.user?.id);
  useEffect(() => { void loadToolDetailsPreference(accountId); }, [accountId]);
  return useToolDetailsPreference(s => s.accountId === accountId && s.on);
}
