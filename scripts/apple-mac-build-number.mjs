#!/usr/bin/env node
// Same reservation policy as iOS, with a separate app record and artifact namespace.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { nextBuildNumber, appleToken, uploadedHighWater, reservationRun } from './apple-ios-build-number.mjs';

async function main() {
  if (process.argv[2] === 'reservation') {
    const previous = await reservationRun(process.env.GH_TOKEN, process.env.GITHUB_REPOSITORY, fetch, 'mac-build-number');
    if (previous) appendFileSync(process.env.GITHUB_OUTPUT, `artifact_id=${previous.id}\nrun_id=${previous.run}\n`);
    return;
  }
  let uploaded = '0';
  if (process.env.DRY_RUN === 'false') {
    const token = appleToken(readFileSync(process.env.ASC_KEY_PATH), process.env.APP_STORE_CONNECT_KEY_ID, process.env.APP_STORE_CONNECT_ISSUER_ID);
    uploaded = await uploadedHighWater(token, fetch, 'so.swarms.app.macos');
  }
  const reserved = process.env.HAS_RESERVATION === 'true' ? readFileSync(`${process.env.RUNNER_TEMP}/mac-build-number/build-number.txt`, 'utf8').trim() : '0';
  const number = nextBuildNumber({ run: process.env.GITHUB_RUN_NUMBER, attempt: process.env.GITHUB_RUN_ATTEMPT, offset: process.env.BUILD_NUMBER_OFFSET, reserved, uploaded });
  writeFileSync(`${process.env.RUNNER_TEMP}/build-number.txt`, `${number}\n`);
  appendFileSync(process.env.GITHUB_ENV, `BUILD_NUMBER=${number}\n`);
  console.log(`Reserved Mac App Store build ${number}.`);
}
main().catch(() => { console.error('::error::Could not reserve a unique Mac build number. Check reservation artifacts and App Store Connect access to so.swarms.app.macos (6843963703). No archive or upload was started.'); process.exitCode = 1; });
