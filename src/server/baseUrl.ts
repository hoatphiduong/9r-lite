// Base URL policy for connections and custom nodes. The gateway sends the stored
// API key to whatever host is configured here, so a URL is checked before it is
// accepted: no cloud-metadata targets, and no plain HTTP to a remote host.

const ALLOW_HTTP_UPSTREAM = process.env.ALLOW_HTTP_UPSTREAM === "1";

const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "instance-data", "metadata"]);

function bareHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

function isLinkLocal(host: string): boolean {
  // 169.254.0.0/16 (incl. 169.254.169.254), fe80::/10 and the EC2 IPv6 metadata address.
  return /^169\.254\./.test(host) || host.startsWith("fe80:") || host === "fd00:ec2::254";
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

/** Returns an operator-facing reason to reject the URL, or null when it is acceptable. */
export function baseUrlError(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Base URL must be a valid http(s) URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Base URL must be a valid http(s) URL.";

  const host = bareHost(url);
  if (METADATA_HOSTS.has(host) || isLinkLocal(host)) {
    return "Base URL cannot point at a link-local or cloud metadata address.";
  }
  if (url.protocol === "http:" && !isLoopback(host) && !ALLOW_HTTP_UPSTREAM) {
    return "Base URL must use https:// for a remote host. Set ALLOW_HTTP_UPSTREAM=1 to allow a plain-HTTP LAN upstream.";
  }
  return null;
}

/** Scheme + host, used to detect a base URL that points somewhere new. */
export function originOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}
