import { lazy, Suspense, type ReactNode } from 'react';
import { useStore } from '../../store';
import { isNativeApp } from '../../lib/native';
import '../../styles/mac-download.css';

const MacDownloadFooter = lazy(() => import('./MacDownloadFooter'));

/** Public homepage download, separate from the sign-in form and its lifecycle. */
export function MacDownloadEntry({ children }: { children: ReactNode }) {
  const signedOut = useStore(s => s.authChecked && !s.user && !s.authError);
  const show = signedOut && !isNativeApp && location.pathname === '/' && !location.hash;
  return <div className={show ? 'mac-download-entry mac-download-entry--visible' : 'mac-download-entry'}>
    {children}
    {show && <Suspense fallback={null}><MacDownloadFooter /></Suspense>}
  </div>;
}
