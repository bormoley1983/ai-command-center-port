/**
 * Host-header parsing and loopback allowlist (security boundary).
 *
 * The server binds to loopback and must reject any request whose Host
 * header does not name a loopback interface (DNS-rebinding protection,
 * technical spec: loopback-only until the R1 LAN milestone).
 *
 * Host header grammar (RFC 9110 §5.4): host = uri-host [ ":" port ],
 * where an IPv6 uri-host is always bracketed ("[::1]:3000"). A naive
 * split(':') misparses bracketed IPv6 (returning "["), so this module
 * owns the parsing in one tested place.
 */

/** Hostnames accepted in the Host header. Fail-closed: everything else is rejected. */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Extract the hostname from a Host header value.
 *
 * - "localhost:3000"        -> "localhost"
 * - "127.0.0.1:8080"        -> "127.0.0.1"
 * - "[::1]:3000"            -> "::1"
 * - "[::1]"                 -> "::1"
 * - "localhost"             -> "localhost"
 * - malformed (unbalanced bracket, empty) -> undefined
 */
export function parseHostHeader(host: string): string | undefined {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end === -1) {
      return undefined; // Unbalanced bracket; nothing sane to extract.
    }
    const hostname = host.slice(1, end);
    const rest = host.slice(end + 1);
    if (rest !== '' && !rest.startsWith(':')) {
      return undefined; // Garbage after the closing bracket.
    }
    return hostname === '' ? undefined : hostname;
  }
  if (host === '') {
    return undefined;
  }
  // Non-bracketed hosts (IPv4/hostname) never contain a colon before the
  // port separator, so the first colon splits name from port.
  const colon = host.indexOf(':');
  const hostname = colon === -1 ? host : host.slice(0, colon);
  return hostname === '' ? undefined : hostname;
}

/** True when the hostname is on the loopback allowlist. */
export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

/**
 * Map an allowlisted loopback hostname to an explicit bind address.
 *
 * "localhost" resolution is DNS-dependent (some hosts resolve it to ::1
 * first, others to 127.0.0.1), so the listener binds an explicit address:
 * IPv4 loopback for "localhost", the address itself otherwise.
 */
export function explicitBindAddress(hostname: string): string {
  return hostname === 'localhost' ? '127.0.0.1' : hostname;
}
