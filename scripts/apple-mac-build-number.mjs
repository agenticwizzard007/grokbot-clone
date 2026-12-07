#!/usr/bin/env node
// Same policy and safe diagnostics as iOS, with a separate app record and reservations.
import { runBuildNumber } from './apple-ios-build-number.mjs';

if (!await runBuildNumber({ bundleId: 'so.swarms.app.macos', prefix: 'mac-build-number', label: 'Mac App Store' })) process.exitCode = 1;
