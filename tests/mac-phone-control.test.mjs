import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = file => fs.readFileSync(file, 'utf8');

test('setup and menu controls are direct-build only and share the native settings controls', () => {
  const app = read('apple/Swarm/SwarmApp.swift'), view = read('apple/Swarm/MacControlView.swift');
  assert.match(app, /#if !SWARM_APP_STORE\s+Window\("Set up Mac access", id: "mac-access"\)/);
  assert.match(app, /#if os\(macOS\) && !SWARM_APP_STORE\s+\.task \{ if model.macControl.offerOnboarding\(\)/);
  for (const label of ['Set up Mac access...', 'Approve all', 'Connect this Mac', 'Allow control from my phone', 'Open Swarm at login', 'Keep Mac awake while Swarm is on', 'Stop now']) assert.ok(view.includes(label), label);
  assert.match(view, /systemImage: control.agentStatus.controller != nil/);
  assert.match(view, /accessibilityLabel\(control.agentStatus.controller.map/);
  assert.match(view, /#if os\(macOS\) && !SWARM_APP_STORE\s+struct MacControlPermissionsView/);
});

test('native permission probes do not request TCC grants during polling and Settings panes are exact', () => {
  const source = read('apple/Swarm/MacControlController.swift');
  for (const pane of ['Privacy_Accessibility', 'Privacy_ScreenCapture', 'Privacy_AllFiles', 'Privacy_Automation']) assert.ok(source.includes(pane));
  assert.match(source, /automationPermission\(ask: false\)/);
  assert.match(source, /automationPermission\(ask: true\)/);
  assert.match(source, /com.apple.systemevents/);
  assert.match(source, /Darwin.open\(path, O_RDONLY \| O_NOFOLLOW \| O_CLOEXEC\)/);
  assert.match(source, /Darwin.close\(fd\)/);
  assert.doesNotMatch(source, /Privacy_ListenEvent|CGRequestListenEventAccess/);
  const plist = read('apple/Configuration/macOS-Info.plist');
  for (const key of ['NSAppleEventsUsageDescription', 'NSScreenCaptureUsageDescription']) assert.ok(plist.includes(key));
  assert.match(read('apple/Configuration/Swarm.entitlements'), /com.apple.security.automation.apple-events/);
});

test('relaunch uses verified saved grants and ordinary Quit still completes process cleanup', () => {
  const source = read('apple/Swarm/MacControlController.swift');
  assert.match(source, /savedGrant\?\.allowsAutomaticReconnect == true && status.connectionGranted/);
  assert.match(source, /if automatic && grant == nil[\s\S]*?throw MacControlError/);
  assert.match(source, /if disableReconnect \{ suspendReconnect\(\) \}/);
  assert.match(source, /"type": "prepare-quit"/);
  assert.match(source, /statusFile\?\.read\(\)\?\.quitting/);
  assert.match(source, /processLifecycle.finishForQuit\(\)/);
  const restart = source.slice(source.indexOf('func restartSwarm()'), source.indexOf('func refreshLoginStatus()'));
  assert.ok(restart.indexOf('stopForQuit()') < restart.indexOf('NSWorkspace.shared.openApplication'), 'Owned processes stop before a replacement app opens');
  assert.match(restart, /relaunching = true/);
  const phoneSetting = source.slice(source.indexOf('func setAllowPhoneControl'), source.indexOf('private func sendNative'));
  assert.match(phoneSetting, /if !saved \{[\s\S]*?MacControlStopPending[\s\S]*?stop\(/, 'A failed save cannot leave a stale On preference eligible for relaunch');
  assert.match(source, /\$0.stoppedByUser = false; \$0.remoteControl = allowPhoneControl/);
  assert.match(source, /kIOPMAssertionTypePreventUserIdleSystemSleep/);
  assert.doesNotMatch(source, /kIOPMAssertionTypePreventUserIdleDisplaySleep/);
  assert.match(source, /SMAppService.mainApp.register\(\)/);
  assert.match(source, /SMAppService.mainApp.unregister\(\)/);
  assert.match(source, /awake.update\(connected: running && connected, enabled: keepAwake\)/);
});

test('grant permission controls stop, pairing and relaunch while selection is display only', () => {
  const api = read('apple/Swarm/MacControlAPI.swift');
  const policy = read('apple/Swarm/MacControlPolicy.swift');
  const source = read('apple/Swarm/MacControlController.swift');
  assert.match(api, /let granted: Bool\?/);
  assert.match(api, /let selected: String\?/);
  assert.match(api, /MacControlPolicy.connectionGranted\(granted: granted, enabled: enabled, paired: paired\)/);
  assert.match(policy, /\(granted \?\? enabled\) && paired/);
  assert.doesNotMatch(source, /status\.enabled|localSelected/);
  assert.match(source, /if !status.connectionGranted \{ grant = nil \}/);
  assert.match(source, /savedGrant\?\.allowsAutomaticReconnect == true && status.connectionGranted/);
  assert.match(source, /if !status.connectionGranted \{ stop\(/);
  assert.match(source, /accessGranted = status.accessGranted/);
  assert.equal(source.match(/status\.selected/g)?.length, 1, 'Selection is consumed only for display');
  assert.match(source, /selectedComputer = status.selected/);
  assert.match(source, /selectedComputer = nil/);
  const view = read('apple/Swarm/MacControlView.swift');
  assert.equal(view.match(/Text\(control.agentsRunOnLabel\)/g)?.length, 2, 'Settings and menu show the same read-only selection');
  assert.equal(view.match(/Switch the computer from your phone or the web app\./g)?.length, 2);
  assert.ok(view.includes('Input Monitoring is not required, because Swarm sends clicks and typing through Accessibility and the Stop shortcut does not read your keyboard.'));
  assert.ok(view.includes('Turning this off blocks the live screen and remote actions from your phone. Chats with Bots still run on the selected computer. Stop halts everything.'));
});

test('new native documentation and UI copy avoid em and en dashes', () => {
  for (const file of ['docs/mac-control.md', 'docs/phone-mac-control.md', 'apple/Swarm/MacControlView.swift']) assert.doesNotMatch(read(file), /[\u2013\u2014]/, file);
});
