import dns from 'node:dns';
import net from 'node:net';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import type { FetchLike } from '../http/httpClient.js';
import { log } from '../logger.js';

/**
 * Guard against downloads from local and private addresses (SSRF).
 *
 * ingest_document fetches URLs from tool input and from API responses. Without this guard, an article with
 * hidden instructions could make an agent fetch from services on the server or the home network
 * (127.0.0.1, 192.168.x.x, Tailscale 100.64.0.0/10 …) and index the response.
 *
 * Two layers:
 * 1. Before every request (including every redirect) the host name is resolved, and all addresses must be public.
 * 2. When connecting, the name is resolved again in a custom `lookup`, and only addresses that pass the check are used.
 *    That way DNS rebinding cannot move the connection to a local address after the check (pinning).
 */

const blocked = new net.BlockList();
// IPv4
for (const [addr, prefix] of [
  ['0.0.0.0', 8], // "this" network, 0.0.0.0
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT, also Tailscale
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (incl. cloud metadata services)
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. 255.255.255.255
] as const)
  blocked.addSubnet(addr, prefix, 'ipv4');
// IPv6. IPv4-mapped addresses (::ffff:a.b.c.d) are checked by BlockList against the IPv4 rules above.
for (const [addr, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64 (can point into local IPv4 networks)
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (carries an IPv4 address)
  ['fc00::', 7], // ULA
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const)
  blocked.addSubnet(addr, prefix, 'ipv6');

export class BlockedAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedAddressError';
  }
}

/** `true` only for valid, publicly routable IP addresses. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  return !blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

export const systemResolver: Resolver = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function blockedMessage(host: string, address: string): string {
  return (
    `${host} points to a local or private address (${address}). ` +
    'The server does not fetch from local networks, loopback or private addresses.'
  );
}

/** Throws `BlockedAddressError` if the URL points to a non-public address. */
export async function assertPublicDestination(url: URL, resolve: Resolver): Promise<void> {
  const host = bareHost(url);
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new BlockedAddressError(blockedMessage(host, host));
    return;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) throw new BlockedAddressError(blockedMessage(host, 'loopback'));
  let addrs: { address: string; family: number }[];
  try {
    addrs = await resolve(host);
  } catch (err) {
    throw new BlockedAddressError(`Could not resolve ${host}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (addrs.length === 0) throw new BlockedAddressError(`No address found for ${host}.`);
  const bad = addrs.find((a) => !isPublicAddress(a.address));
  if (bad) throw new BlockedAddressError(blockedMessage(host, bad.address));
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

/**
 * `lookup` for socket connections: resolves the name and only passes on addresses that are public.
 * Supports both single answers and `all: true` (which Node uses with autoSelectFamily).
 */
export function createGuardedLookup(resolve: Resolver) {
  return (hostname: string, options: { all?: boolean } | number | undefined, callback: LookupCallback): void => {
    const all = typeof options === 'object' && options?.all === true;
    resolve(hostname).then(
      (addrs) => {
        const bad = addrs.find((a) => !isPublicAddress(a.address));
        if (addrs.length === 0 || bad) {
          callback(new BlockedAddressError(blockedMessage(hostname, bad?.address ?? 'no address')), '', 0);
          return;
        }
        if (all) callback(null, addrs.map((a) => ({ address: a.address, family: a.family })));
        else callback(null, addrs[0]!.address, addrs[0]!.family);
      },
      (err: NodeJS.ErrnoException) => callback(err, '', 0),
    );
  };
}

/**
 * fetch for document downloads with IP pinning when connecting.
 * With NODE_USE_ENV_PROXY=1 and HTTPS_PROXY the proxy does the DNS lookup; then only the check before each request applies.
 */
export function createGuardedFetch(resolve: Resolver = systemResolver): FetchLike {
  const viaProxy = process.env['NODE_USE_ENV_PROXY'] === '1' && !!(process.env['HTTPS_PROXY'] || process.env['https_proxy']);
  const dispatcher = viaProxy
    ? new EnvHttpProxyAgent()
    : new Agent({ connect: { lookup: createGuardedLookup(resolve) as unknown as net.LookupFunction } });
  if (viaProxy) log.warn('Downloads go via HTTPS_PROXY: addresses are checked before each request, but IP pinning when connecting is off.');
  return ((input: string | URL, init?: RequestInit) =>
    undiciFetch(input, { ...(init as object), dispatcher } as Parameters<typeof undiciFetch>[1])) as unknown as FetchLike;
}
