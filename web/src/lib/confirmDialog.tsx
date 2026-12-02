import { useSyncExternalStore } from 'react';
import { Modal } from '../components/modals/Modal';
import { ButtonGroup, Page } from '../components/layout';

/** One app-wide confirm dialog. Call confirmDialog(); App mounts <ConfirmPortal /> once. */
export interface ConfirmRequest { title: string; body?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean }
type Pending = ConfirmRequest & { id: number; resolve: (ok: boolean) => void };

let pending: Pending | null = null;
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function confirmDialog(request: ConfirmRequest): Promise<boolean> {
  // A second request replaces an open one; the replaced caller sees Cancel.
  pending?.resolve(false);
  return new Promise<boolean>(resolve => {
    pending = { ...request, id: nextId++, resolve };
    emit();
  });
}

function settle(ok: boolean) {
  const current = pending;
  if (!current) return;
  pending = null;
  emit();
  current.resolve(ok);
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => pending;

export function ConfirmPortal() {
  const request = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!request) return null;
  return <Modal key={request.id} onClose={() => settle(false)} className="confirm-dialog" label={request.title}>
    <Page title={request.title} helper={request.body}>
      <ButtonGroup stack>
        <button type="button" className="btn btn--secondary" onClick={() => settle(false)}>{request.cancelLabel ?? 'Cancel'}</button>
        <button type="button" className={`btn ${request.danger ? 'cfg-btn--danger' : 'btn--primary'}`} onClick={() => settle(true)}>{request.confirmLabel ?? 'Confirm'}</button>
      </ButtonGroup>
    </Page>
  </Modal>;
}
