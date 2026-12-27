// Load the checkout's actual client and its pinned Storage SDK, not the harness copy.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , checkout, host] = process.argv;
assert.match(host, /^http:\/\/127\.0\.0\.1:\d+$/);
process.env.STORAGE_EMULATOR_HOST = host;
process.env.GCLOUD_PROJECT = 'demo-firelite';
const client = resolve(checkout, 'functions/src/core/gcp-storage.client.ts');
const { gcpStorageClient } = await import(pathToFileURL(client));
const bucket = gcpStorageClient.get().bucket('demo-firelite.appspot.com');
for (const resumable of [true, false]) {
  console.log('Application binary upload: resumable =', resumable);
  const file = bucket.file(`integration/fixture ${resumable}.bin`);
  const data = Buffer.from([0, 255, 13, 10, 128]);
  try {
    await file.save(data, { resumable, contentType: 'application/octet-stream' });
  } catch (error) {
    if (error.code !== 'FILE_NO_UPLOAD') throw error;
    console.error('FAIL: SDK rejected checksum and deleted the object');
    process.exitCode = 1;
    continue;
  }
  assert.deepEqual((await file.download())[0], data);
  assert.equal((await file.getMetadata())[0].name, file.name);
  await file.delete();
  assert.equal((await file.exists())[0], false);
  console.log('Application binary round trip passed');
}
