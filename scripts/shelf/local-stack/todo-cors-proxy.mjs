// 手元の Web → todo のローカル API への中継（scripts/shelf/local-stack/start.sh が起こす）。
// todo API の CORS は本番の Web のオリジンしか通さないので、CORS のヘッダーを足し、Authorization を todo の .dev.vars の値に差し替える
import http from "node:http";
import fs from "node:fs";
const [, , listenPort, targetPort, devVarsPath] = process.argv;
const secret = fs.readFileSync(devVarsPath, "utf8").match(/^API_SECRET=(.*)$/m)[1].trim().replace(/^"|"$/g, "");
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};
http.createServer((req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const headers = { ...req.headers, authorization: `Bearer ${secret}`, host: `localhost:${targetPort}` };
    const p = http.request({ host: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers }, (pr) => {
      res.writeHead(pr.statusCode, { ...pr.headers, ...cors });
      pr.pipe(res);
    });
    p.on("error", (e) => { res.writeHead(502, cors); res.end(String(e)); });
    p.end(Buffer.concat(chunks));
  });
}).listen(Number(listenPort), "127.0.0.1", () => console.log(`proxy :${listenPort} -> :${targetPort}`));
