// Vitest global setup: full test suites on one machine take turns, across every worktree.
//
// A suite uses every core and several GB, so agents testing in parallel worktrees slow each other
// until tests time out. Holding a localhost port is the lock: the system frees it however the
// holder exits, so it can never go stale. Runs that name test files start at once, and so does CI.
import { createServer } from "node:net";

const PORT = 47613;
const RETRY_MS = 500;
const MAX_WAIT_MS = 10 * 60_000;

/** The listening server, or `undefined` while another process holds the port. */
const tryAcquire = () =>
  new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error) => (error.code === "EADDRINUSE" ? resolve(undefined) : reject(error)));
    server.listen({ host: "127.0.0.1", port: PORT, exclusive: true }, () => {
      server.unref();
      resolve(server);
    });
  });

export default async function setup(project) {
  const namesFiles = process.argv.some((arg) => /\.test\.tsx?$/.test(arg));
  if (process.env.CI || project.config.watch || namesFiles) return;
  const start = Date.now();
  let lock = await tryAcquire();
  if (!lock) console.log(`Waiting for another test suite on this machine (port ${PORT})...`);
  while (!lock) {
    if (Date.now() - start > MAX_WAIT_MS) {
      console.log("Still busy after 10 minutes: running anyway.");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    lock = await tryAcquire();
  }
  return () => new Promise((resolve) => lock.close(resolve));
}
