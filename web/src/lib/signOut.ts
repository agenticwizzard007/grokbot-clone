import { api } from './api';
import { toast } from './toast';
import { useStore } from '../store';

/**
 * The one sign-out action: the navigation drawer's account menu and Settings > Account both call it.
 * Ends this browser's session, clears the signed-in state and reloads to the sign-in screen.
 * Resolves false (after a toast) when the server could not be reached, so callers can re-enable.
 */
export async function signOut(): Promise<boolean> {
  try { await api.logout(); }
  catch { toast('Couldn\'t sign out. Check your connection and try again.', { tone: 'error' }); return false; }
  useStore.getState().set({ user: null, bots: [], transcripts: {}, live: {}, routines: {} });
  location.reload();
  return true;
}
