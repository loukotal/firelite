// End-to-end test of the public multi-port CLI and real Node worker. No Firebase credentials.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const dir = await mkdtemp(join(tmpdir(), "firelite-emulators-"));
const project = "demo-firelite";
const bucket = `${project}.appspot.com`;
const topic = `projects/${project}/topics/events`;
const fixture = `
const calls = {};
exports.results = Object.assign((req,res) => res.end(JSON.stringify(calls)), {
  __trigger: { httpsTrigger: {} }
});
exports.queue = Object.assign(async (req,res) => {
  // A synchronous dispatch loop deadlocks here if the server waits on this
  // function without servicing its other emulator listeners.
  const health = await fetch(req.headers['x-health-url'],
    {signal: AbortSignal.timeout(2000)});
  if (!health.ok || req.body?.data?.reject) {
    res.statusCode = 409;
    res.end('not accepted');
    return;
  }
  calls.task = {body:req.body, name:req.headers['x-cloudtasks-taskname'], value:req.headers['x-fixture']};
  res.end('ok');
}, { __trigger: { taskQueueTrigger: {} } });
exports.legacy = Object.assign((message, context) => { calls.gen1 = { message, context }; }, {
  __trigger: { eventTrigger: {eventType:'google.pubsub.topic.publish', resource:'${topic}'} }
});
exports.news = Object.assign(event => { calls.gen2 = event; }, {
  __endpoint: { platform:'gcfv2', eventTrigger: {eventType:'google.cloud.pubsub.topic.v1.messagePublished', eventFilters:{topic:'events'}} }
});
exports.upload = Object.assign(event => { calls.object = event; }, {
  __endpoint: { platform:'gcfv2', eventTrigger: {eventType:'google.cloud.storage.object.v1.finalized', eventFilters:{bucket:'${bucket}'}} }
});
`;
await writeFile(join(dir, "index.js"), fixture);
const services = ["auth", "storage", "tasks", "pubsub", "functions"];
const reservations = services.map(() => createServer().listen(0, "127.0.0.1"));
await Promise.all(reservations.map(s => once(s, "listening")));
const port = Object.fromEntries(services.map((key, i) => [key, reservations[i].address().port]));
await Promise.all(reservations.map(s => new Promise(resolve => s.close(resolve))));
const urls = Object.fromEntries(services.map(key => [key, `http://127.0.0.1:${port[key]}`]));
const binary = process.env.FIRELITE_BIN;
const child = spawn(binary || "cargo", [
  ...(binary ? [] : ["run", "-p", "firelite", "--"]),
  "emulators", "--project", project, "--watch", dir, "--no-reload",
  ...services.flatMap(key => [`--${key}-port`, String(port[key])])
], { cwd: new URL("../../", import.meta.url), stdio: ["ignore", "ignore", "inherit"] });
const exited = once(child, "exit");
async function waitFor(probe) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (child.exitCode != null || child.signalCode) throw new Error("emulators stopped early");
    const result = await probe();
    if (result) return result;
    await sleep(50);
  }
  throw new Error("emulator readiness or delivery timeout");
}
async function json(url, method = "GET", body) {
  const response = await fetch(url, { method, headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, `${method} ${url}: ${response.status}`);
  return response.json();
}
try {
  await waitFor(async () => (await fetch(`${urls.functions}/__/health`).catch(() => null))?.ok);
  for (const service of services) assert.ok((await fetch(`${urls[service]}/__/health`)).ok, service);
  const upload = await fetch(`${urls.storage}/v0/b/${bucket}/o?name=sample.txt`, {method:"POST",body:"hello"});
  assert.ok(upload.ok);
  assert.equal((await json(`${urls.auth}/v0/b/${bucket}/o/sample.txt`)).size, "5");
  await json(`${urls.pubsub}/v1/${topic}`, "PUT", {});
  const published = await json(`${urls.pubsub}/v1/${topic}:publish`, "POST", {messages:[{data:"aGVsbG8="}]});
  const body = { data: { id: "local-job" } };
  const task = await json(`${urls.tasks}/projects/${project}/locations/us-central1/queues/queue/tasks`, "POST", {
    task: { httpRequest: { headers: { "Content-Type": "application/json", "X-Fixture": "ok", "X-Health-Url": urls.auth + "/__/health" },
      body: Buffer.from(JSON.stringify(body)).toString("base64") } }
  });
  const calls = await waitFor(async () => {
    const values = await json(`${urls.functions}/${project}/us-central1/results`);
    if (values.gen1 && values.gen2 && values.object && values.task) return values;
  });
  assert.equal(calls.gen1.message.data, "aGVsbG8=");
  assert.equal(calls.gen1.context.resource.name, topic);
  assert.equal(calls.gen2.data.message.messageId, published.messageIds[0]);
  assert.equal(calls.gen2.id, published.messageIds[0]);
  assert.equal(calls.object.data.bucket, bucket);
  assert.equal(calls.object.subject, "objects/sample.txt");
  assert.deepEqual(calls.task, { body, name:task.name, value:"ok" });
  const rejected = await fetch(`${urls.tasks}/projects/${project}/locations/us-central1/queues/queue/tasks`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ task: { httpRequest: { headers: { "Content-Type": "application/json", "X-Health-Url": urls.auth + "/__/health" },
      body: Buffer.from(JSON.stringify({data:{reject:true}})).toString("base64") } } })
  });
  assert.equal(rejected.status, 502);
  await rejected.text();
  console.log("Multi-port shared state, Gen 1/2 events and reentrant task dispatch passed");
} finally {
  child.kill("SIGTERM");
  const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
  await exited;
  clearTimeout(kill);
  await rm(dir, {recursive:true,force:true});
}
