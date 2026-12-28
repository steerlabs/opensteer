// TRIAL ONLY. HTTPS for the trial's names on this Mac's own address: the account service's names go
// to the account service, every other name to the tunnel stand-in. Needs root for port 443.
import { appendFileSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { connect } from "node:net";

const {
  SWITCH_ADDRESS: address,
  SWITCH_DOMAIN: domain,
  SWITCH_LOG: file,
  SWITCH_TLS: tls,
  SWITCH_REFUSE: refuse,
} = process.env;
const port = (host) => (host === `account.${domain}` || host === `portal.${domain}` ? 4142 : 4171);
const name = (incoming) => (incoming.headers.host ?? "").split(":")[0];
const headers = (incoming) => ({
  ...incoming.headers,
  "x-forwarded-for": address,
  "x-forwarded-host": incoming.headers.host,
  "x-forwarded-proto": "https",
});
// What was refused, by path only: an address can carry a sign-in after its question mark.
const log = (entry) =>
  appendFileSync(
    file,
    `${JSON.stringify({ at: new Date().toISOString().slice(11, 23), ...entry })}\n`,
  );
// The scene "refused": from the moment the old Home's address answers nothing, every request to a Home
// under one path is answered 404 for so many seconds, as while the new one is only just starting.
let refusing = null;
setInterval(() => {
  try {
    const asked = JSON.parse(readFileSync(refuse, "utf8"));
    if (refusing?.id !== asked.id) refusing = { ...asked, began: 0, ended: false };
  } catch {
    refusing = null;
  }
  if (refusing?.began && !refusing.ended && Date.now() - refusing.began > refusing.seconds * 1000) {
    refusing.ended = true;
    log({ REFUSING: "ends" });
  }
}, 100).unref();
const gone = (incoming) => {
  if (!refusing || refusing.began || port(name(incoming)) !== 4171) return;
  refusing.began = Date.now();
  log({ REFUSING: "begins", path: refusing.path, seconds: refusing.seconds });
};
const refused = (incoming) =>
  refusing?.began &&
  !refusing.ended &&
  port(name(incoming)) === 4171 &&
  incoming.url.startsWith(refusing.path);
const server = createServer(
  { cert: readFileSync(`${tls}/leaf.pem`), key: readFileSync(`${tls}/leaf.key`) },
  (incoming, outgoing) => {
    const path = incoming.url.split("?")[0].slice(0, 90);
    if (refused(incoming)) {
      log({ refused: path, by: (incoming.headers["user-agent"] ?? "").slice(0, 24) });
      outgoing.writeHead(404, { "content-type": "text/plain" }).end("not here");
      return;
    }
    const forward = request(
      {
        agent: false,
        headers: headers(incoming),
        host: "127.0.0.1",
        method: incoming.method,
        path: incoming.url,
        port: port(name(incoming)),
      },
      (answer) => {
        if (answer.statusCode >= 500) gone(incoming);
        if (answer.statusCode >= 400)
          log({ host: name(incoming).split(".")[0].slice(0, 16), path, status: answer.statusCode });
        outgoing.writeHead(answer.statusCode, answer.headers);
        answer.pipe(outgoing);
      },
    );
    forward.on("error", (error) => {
      log({ host: name(incoming).split(".")[0].slice(0, 16), path, error: error.code });
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    });
    outgoing.on("close", () => forward.destroy());
    incoming.pipe(forward);
  },
);
server.on("upgrade", (incoming, socket, head) => {
  const forward = connect(port(name(incoming)), "127.0.0.1", () => {
    const lines = Object.entries(headers(incoming)).map(([key, value]) => `${key}: ${value}`);
    forward.write(`${incoming.method} ${incoming.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) forward.write(head);
    socket.pipe(forward).pipe(socket);
  });
  for (const [one, other] of [
    [forward, socket],
    [socket, forward],
  ]) {
    one.on("error", () => other.destroy());
    one.on("close", () => other.destroy());
  }
});
server.listen(443, address, () => console.log("front listens"));
