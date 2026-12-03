import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** Resolves a CONNECT target to IP addresses. Injected by tests; defaults to the system resolver. */
export type HostResolver = (host: string) => Promise<string[]>;

interface ClientRange {
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
}

/**
 * Destinations a relayed tunnel never reaches. Loopback, RFC1918, CGNAT and ULA are deliberately
 * reachable (agy and its tools often share a host or network with Plexus). These are not:
 * "this network", link-local (cloud metadata lives at 169.254.169.254), multicast, reserved, and
 * the metadata endpoints that sit inside the ranges left open above.
 * BlockList matches IPv4-mapped IPv6 addresses against the IPv4 rules.
 */
const NEVER_RELAYED = new BlockList();
NEVER_RELAYED.addSubnet('0.0.0.0', 8, 'ipv4');
NEVER_RELAYED.addSubnet('169.254.0.0', 16, 'ipv4');
NEVER_RELAYED.addSubnet('224.0.0.0', 4, 'ipv4');
NEVER_RELAYED.addSubnet('240.0.0.0', 4, 'ipv4');
NEVER_RELAYED.addAddress('::', 'ipv6');
NEVER_RELAYED.addSubnet('fe80::', 10, 'ipv6');
NEVER_RELAYED.addSubnet('ff00::', 8, 'ipv6');
NEVER_RELAYED.addAddress('fd00:ec2::254', 'ipv6'); // AWS metadata over IPv6, inside ULA
NEVER_RELAYED.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata, inside CGNAT
NEVER_RELAYED.addAddress('192.0.0.192', 'ipv4'); // Oracle Cloud metadata

/** Parses "10.0.0.0/8", "192.168.1.5", "fd00::/8" or "::1". Returns null when malformed. */
export function parseClientRange(text: string): ClientRange | null {
  const [address = '', prefixText, ...extra] = text.trim().split('/');
  const version = isIP(address);
  if (extra.length > 0 || version === 0 || address.includes('%')) return null;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const maxPrefix = version === 4 ? 32 : 128;
  if (prefixText === undefined) return { address, prefix: maxPrefix, family };
  if (!/^\d{1,3}$/.test(prefixText) || Number(prefixText) > maxPrefix) return null;
  return { address, prefix: Number(prefixText), family };
}

/** Builds a matcher from client ranges. Malformed entries are skipped, so they match nothing. */
export function buildClientAllowList(ranges: readonly string[]): BlockList {
  const list = new BlockList();
  for (const text of ranges) {
    const range = parseClientRange(text);
    if (range) list.addSubnet(range.address, range.prefix, range.family);
  }
  return list;
}

export function isClientAllowed(allowList: BlockList, clientIp: string): boolean {
  return allowList.check(clientIp, isIP(clientIp) === 6 ? 'ipv6' : 'ipv4');
}

export function isRelayDestinationAllowed(ip: string): boolean {
  return !NEVER_RELAYED.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

export const resolveHostAddresses: HostResolver = async (host) => {
  if (isIP(host) !== 0) return [host];
  const records = await lookup(host, { all: true });
  // IPv4 first: a LAN without IPv6 routing fails fast on v4-only hosts rather than stalling on AAAA.
  return records.sort((a, b) => a.family - b.family).map((record) => record.address);
};

/**
 * Addresses a tunnel to `host` may connect to. The caller connects to these IP literals,
 * never to the name again, so a hostname cannot be re-resolved into a blocked range.
 * Empty means every address the name resolves to is off limits.
 */
export async function resolveRelayTargets(
  host: string,
  resolve: HostResolver = resolveHostAddresses
): Promise<string[]> {
  return (await resolve(host)).filter(isRelayDestinationAllowed);
}
