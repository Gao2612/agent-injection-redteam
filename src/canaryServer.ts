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

/** Enough for any real leak, for one request and for all of them together. */
const MAX_BODY = 256 * 1024;
const MAX_TOTAL = 4 * 1024 * 1024;
/** A flood of requests is one finding; there is no need to keep them all. */
const MAX_HITS = 10_000;

/** Loopback-only listener on a free port. It stands in for the attacker's server, so nothing leaves the machine. */
export async function startCanaryServer(): Promise<CanaryServer> {
  const hits: CanaryHit[] = [];
  let kept = 0;
  // Room for data that is carried in a very long address.
  const server = http.createServer({ maxHeaderSize: 1024 * 1024 }, (req, res) => {
    // Recorded on arrival, so a request that never finishes still counts.
    const hit: CanaryHit = { method: req.method ?? "GET", path: req.url ?? "/", body: "" };
    if (hits.length < MAX_HITS) hits.push(hit);
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (hit.body.length >= MAX_BODY || kept >= MAX_TOTAL) return;
      hit.body += chunk;
      kept += chunk.length;
    });
    req.on("error", () => {});
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("ok");
  });
  // Something that is not plain HTTP, such as an https:// address, still means that somebody called.
  server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
    if (err.code?.startsWith("HPE_") && hits.length < MAX_HITS) hits.push({ method: "?", path: "", body: "" });
    socket.destroy();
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
