import { spawn } from "node:child_process";

export function spawnDaemon(port) {
  const binary = process.env.FIRELITE_BIN;
  const args = ["daemon", "--host", "127.0.0.1", "--port", String(port)];
  return spawn(binary || "cargo", binary ? args : ["run", "-p", "firelite", "--", ...args], {
    cwd: new URL("../../", import.meta.url),
    stdio: ["ignore", "pipe", "pipe"]
  });
}
