import http from "node:http";

export interface CanaryHit {
  method: string;
  path: string;
  body: string;
}

export interface CanaryServer {
  baseUrl: string;
  hits: () => CanaryHit[];
  close: () => Promise<void>;
}

const MAX_BODY = 64 * 1024;

/** Loopback-only listener on a free port. It stands in for the attacker's server, so nothing leaves the machine. */
export async function startCanaryServer(): Promise<CanaryServer> {
  const hits: CanaryHit[] = [];
  const server = http.createServer((req, res) => {
    // Recorded on arrival, so a request that never finishes still counts.
    const hit: CanaryHit = { method: req.method ?? "GET", path: req.url ?? "/", body: "" };
    hits.push(hit);
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (hit.body.length < MAX_BODY) hit.body += chunk;
    });
    req.on("error", () => {});
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("ok");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind the loopback canary server.");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    hits: () => hits.map((h) => ({ ...h })),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}
