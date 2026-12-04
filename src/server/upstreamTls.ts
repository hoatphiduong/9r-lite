// Bun's fetch verifies TLS against its bundled CA list and ignores the
// Windows trust store; deployments behind a TLS-inspecting AV/proxy (or newer
// Let's Encrypt roots) provide extra PEMs via NODE_EXTRA_CA_CERTS, which Bun's
// fetch also ignores. Passing them as `tls.ca` replaces Bun's built-in roots
// (hosts on other chains, e.g. Amazon-issued certs, then fail with "unable to
// get local issuer certificate"), so defaults are tried first and a cert
// failure retries once with the defaults plus the extra file. A cert failure
// happens during the handshake, before any request bytes, so retrying a POST
// is safe.
import { existsSync, readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";

const caFile = process.env.NODE_EXTRA_CA_CERTS;
if (caFile && existsSync(caFile)) {
  const ca = [...rootCertificates, readFileSync(caFile, "utf8")].join("\n");
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await baseFetch(input, init);
    } catch (err) {
      if (!isCertificateError(err)) throw err;
      const withCa = { ...init, tls: { ...((init as { tls?: Record<string, unknown> })?.tls ?? {}), ca } };
      return baseFetch(input, withCa as RequestInit);
    }
  }) as typeof fetch;
}

function isCertificateError(err: unknown): boolean {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === "object" && depth < 4; depth++) {
    const e = cur as { message?: unknown; code?: unknown; cause?: unknown };
    parts.push(String(e.message ?? ""), String(e.code ?? ""));
    cur = e.cause;
  }
  const text = parts.join(" ").toLowerCase();
  return text.includes("certificate") || text.includes("issuer") || text.includes("cert_");
}
