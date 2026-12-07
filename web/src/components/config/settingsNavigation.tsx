import { Brain, Blocks, ChevronRight, CircleUserRound, Gauge, KeyRound, Lock, MessageCircle, Monitor, LayoutDashboard, PanelsTopLeft, Server, Settings as SettingsIcon, Smartphone, Laptop, ShieldCheck, Terminal, Users, type LucideIcon } from 'lucide-react';
import { navigation } from '../../configStore';
import { SETTINGS_LABELS } from '../../lib/navigation';
import type { AppSection } from '../../configStore';

// Learning and connected apps keep distinct icons.
// phoneIcon replaces icon in the phone list, where Layout and Dashboards sit side by side.
export type NavItem = { id: AppSection | 'dashboards'; label: string; icon: LucideIcon; phoneIcon?: LucideIcon; keywords: string };
export const NAV: { group: string; items: NavItem[] }[] = [
  { group: 'Workspace', items: [
    { id: 'general', label: SETTINGS_LABELS.general, icon: SettingsIcon, keywords: 'details panel time zone keyboard diagnostics' },
    { id: 'dashboards', label: 'Dashboards', icon: LayoutDashboard, keywords: 'create manage widgets' },
    { id: 'appearance', label: 'Layout', icon: LayoutDashboard, phoneIcon: PanelsTopLeft, keywords: 'layout sidebar navigation home dashboard shortcuts export import history reset' },
    { id: 'agents', label: SETTINGS_LABELS.agents, icon: Users, keywords: 'handoffs send team standing links automatic loops defaults limits approval' },
    { id: 'account', label: SETTINGS_LABELS.account, icon: CircleUserRound, keywords: 'profile name email sign out log out apple delete sessions sign in' },
    { id: 'messaging', label: SETTINGS_LABELS.messaging, icon: MessageCircle, keywords: 'imessage sms text phone number whatsapp voice replies invite friends contact' },
    { id: 'usage', label: SETTINGS_LABELS.usage, icon: Gauge, keywords: 'cost spend money dollars tokens requests billing limits' },
    { id: 'learning', label: SETTINGS_LABELS.learning, icon: Brain, keywords: 'hermes memory skills review approval refine history maintenance' },
    { id: 'computers', label: SETTINGS_LABELS.computers, icon: Monitor, keywords: 'mac cloud screens picker wake remote control' },
    { id: 'computer', label: SETTINGS_LABELS.computer, icon: Monitor, keywords: 'vm cloud browser screen desktop pc linux macos companion sleep wake reset device access accessibility recording files automation' },
    { id: 'permissions', label: SETTINGS_LABELS.permissions, icon: ShieldCheck, keywords: 'approvals always allow ask again tools' },
    { id: 'vault', label: SETTINGS_LABELS.vault, icon: Lock, keywords: 'password passwords vault login logins card cards secure note totp one-time code autofill credentials' },
    // Shown only where they apply (see deviceNavFilter): Your Mac in the iPhone app, Phone in the Mac app.
    { id: 'mac', label: SETTINGS_LABELS.mac, icon: Laptop, keywords: 'mac control remote screen take over stop open app url claude code codex plan' },
    { id: 'phone', label: SETTINGS_LABELS.phone, icon: Smartphone, keywords: 'iphone link qr code pair phone control revoke' },
  ] },
  { group: 'Connections', items: [
    { id: 'subscriptions', label: 'Models and access', icon: Terminal, keywords: 'chatgpt codex claude code cli bridge connect subscription plan login auth api' },
    { id: 'keys', label: SETTINGS_LABELS.keys, icon: KeyRound, keywords: 'openrouter model provider key composio default model platform voice xai admin' },
    { id: 'apps', label: SETTINGS_LABELS.apps, icon: Blocks, keywords: 'composio gmail google calendar slack notion integrations connect' },
    { id: 'mcp', label: SETTINGS_LABELS.mcp, icon: Server, keywords: 'mcp custom tools server url command stdio headers token' },
  ] },
];
const NATIVE = typeof navigator !== 'undefined' ? navigator.userAgent : '';
/** Your Mac shows in the iPhone app (or once this browser is linked); Phone shows in the Mac app. */
export function deviceNavFilter(item: NavItem, ua = NATIVE, linked = typeof localStorage !== 'undefined' && localStorage.getItem('swarm.macLinked') === '1') {
  if (item.id === 'mac') return /SwarmNative\/[^ ]* \(iOS\)/.test(ua) || linked;
  if (item.id === 'phone') return /SwarmNative\/[^ ]* \(macOS\)/.test(ua);
  return true;
}
export const matches = (it: NavItem, q: string) => {
  const hay = `${it.label} ${it.keywords}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
};

export function SettingsNavButton({ item, compact = false, strip = false, active, onSelect }: {
  item: NavItem; compact?: boolean; strip?: boolean; active: boolean; onSelect: (id: AppSection | 'dashboards') => void;
}) {
  const Icon = compact ? item.phoneIcon ?? item.icon : item.icon;
  return <button type="button" className={`${strip ? 'settings-strip__item' : 'cfg-nav__item settings-nav__item'}${active ? ' is-active' : ''}`} onClick={() => item.id === 'dashboards' ? navigation.navigate({ kind: 'settings', section: 'appearance', dashboards: true }) : onSelect(item.id)} aria-current={active ? 'page' : undefined}>
    <Icon className="settings-nav__icon" size={compact ? 20 : 18} strokeWidth={1.75} aria-hidden />
    <span className="settings-nav__text">{item.label}</span>
    {compact && <ChevronRight className="settings-nav__chev" size={16} strokeWidth={1.75} aria-hidden />}
  </button>;
}
