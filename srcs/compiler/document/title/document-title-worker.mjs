import { parentPort, workerData } from "node:worker_threads";
import { inspectDocumentTitle } from "./document-title-inspection.mjs";
import { packAdmittedSyntax } from "./admitted-document-syntax.mjs";
import { digest } from "../../storage/content-identity.mjs";

const { bytes, limit, ...details } = workerData;
let syntax;
const title = inspectDocumentTitle(
  bytes,
  details,
  limit
    ? (snapshot) => {
        syntax = packAdmittedSyntax(snapshot, limit);
        if (syntax)
          Object.assign(syntax, { hash: digest(bytes), document: snapshot.document, bytes: bytes.length });
      }
    : undefined,
);
parentPort.postMessage({ title, syntax }, syntax ? [syntax.buffer] : []);
