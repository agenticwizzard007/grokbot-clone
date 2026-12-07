import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const read = name => fs.readFileSync(new URL(`../apple/Swarm/${name}.swift`, import.meta.url), 'utf8');

// These delegate wiring checks complement NativeVoiceTests without opening a
// microphone or requiring a signed-in web session on the build runner.
test('listenCancel preserves queued speech while speakStop flushes it', () => {
  const bridge = read('NativeVoiceBridge');
  const cancel = bridge.match(/case let \.listenCancel\(id\):([^\n]+)/)?.[1];
  assert.match(cancel, /if request\?\.id == id \{ cancelListening\(\) \}/);
  assert.doesNotMatch(cancel, /stopAll|stopSpeaking/);
  assert.match(bridge, /case \.speakStop: stopSpeaking\(\)/);
});

test('failed provisional loads and both download conversions restore only the retained app page', () => {
  const model = read('AppModel');
  for (const callback of ['didFailProvisionalNavigation', 'navigationAction: WKNavigationAction, didBecome', 'navigationResponse: WKNavigationResponse, didBecome']) {
    const start = model.indexOf(callback);
    assert.notEqual(start, -1, callback);
    const body = model.slice(start, model.indexOf('\n    }', start));
    assert.match(body, /restoreVoiceOnRetainedPage\(webView\)/, callback);
  }
  const helper = model.match(/private func restoreVoiceOnRetainedPage[^]*?\n    }/)?.[0];
  assert.match(helper, /if let url = webView.url, server.contains\(url\) \{ nativeVoice.pageCommitted\(\) \}/);
  const bridge = read('NativeVoiceBridge');
  assert.match(bridge, /message\.frameInfo\.isMainFrame/);
  assert.match(bridge, /address\.contains\(frame\)/);
  assert.match(bridge, /address\.contains\(page\)/);
});
