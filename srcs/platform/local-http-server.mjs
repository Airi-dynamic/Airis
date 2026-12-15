import http from "node:http";
import http2 from "node:http2";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, X509Certificate } from "node:crypto";

/** The optional HTTPS transport belongs to this preview, including its key.
 * Production resources and the machine's certificate trust are unchanged. */
export async function createLocalHttpServer({ protocol = "http1", directory, handler }) {
  let certificateDirectory, certificate;
  const connections = new Set(),
    sessions = new Set();
  let server;
  if (protocol === "h2") {
    certificateDirectory = await mkdtemp(path.join(directory ?? tmpdir(), "airi-docs-http2-"));
    try {
      const configuration = path.join(certificateDirectory, "localhost.cnf"),
        keyFile = path.join(certificateDirectory, "localhost.key"),
        certFile = path.join(certificateDirectory, "localhost.crt");
      await writeFile(
        configuration,
        "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=server\n" +
          "[dn]\nCN=localhost\n[server]\nbasicConstraints=CA:FALSE\n" +
          "keyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n" +
          "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1\n",
      );
      await promisify(execFile)("openssl", [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-config",
        configuration,
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ]);
      const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
      certificate = {
        file: certFile,
        spkiSha256: createHash("sha256")
          .update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }))
          .digest("base64"),
      };
      server = http2.createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
        // Connect/Vite retain their ordinary Host checks. HTTP2 supplies that
        // same authority in a pseudo-header rather than an HTTP1 Host field.
        if (request.httpVersionMajor === 2) request.headers.host ??= request.headers[":authority"];
        handler(request, response);
      });
      server.on("connection", (socket) => {
        connections.add(socket);
        socket.once("close", () => connections.delete(socket));
      });
      server.on("session", (session) => {
        sessions.add(session);
        session.once("close", () => sessions.delete(session));
      });
    } catch (error) {
      await rm(certificateDirectory, { recursive: true, force: true });
      throw error;
    }
  } else server = http.createServer(handler);
  let disposal, closing;
  const dispose = () =>
      (disposal ??= certificateDirectory
        ? rm(certificateDirectory, { recursive: true, force: true })
        : Promise.resolve()),
    closed = new Promise((resolve, reject) => {
      server.once("close", () => dispose().then(resolve, reject));
    });
  return {
    server,
    scheme: protocol === "h2" ? "https" : "http",
    certificate,
    closed,
    close() {
      return (closing ??= (async () => {
        if (!server.listening) return dispose();
        server.close();
        if (protocol === "h2") {
          for (const session of sessions) session.destroy();
          for (const socket of connections) socket.destroy();
        } else server.closeAllConnections();
        await closed;
      })());
    },
  };
}
