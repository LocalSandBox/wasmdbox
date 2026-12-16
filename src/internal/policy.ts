import net from 'node:net';
import { domainToASCII } from 'node:url';

export interface PolicyOptions {
  allow?: readonly string[];
  deny?: readonly string[];
  allowPrivate?: boolean;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

type Matcher = (host: string) => boolean;

const DEFAULT_PRIVATE_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
] as const;

const defaultPrivateMatchers = DEFAULT_PRIVATE_CIDRS.map(compile);

export function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

export function createPortChecker(ports?: readonly number[]): (port: number) => void {
  if (ports !== undefined && (!Array.isArray(ports) || !Array.from(ports).every(validPort))) {
    throw new TypeError('Allowed ports must be integers from 1 to 65535');
  }
  const allowedPorts = ports === undefined ? undefined : new Set(ports);
  return (port: number) => {
    if (!validPort(port) || (allowedPorts !== undefined && !allowedPorts.has(port))) {
      throw Object.assign(new Error('Proxy policy denied target port'), { code: 'EPERM' });
    }
  };
}

export function parseDnsOverrides(
  dnsOverrides?: Readonly<Record<string, readonly string[]>>,
): Map<string, ResolvedAddress[]> {
  const overrides = new Map<string, ResolvedAddress[]>();
  for (const [input, values] of Object.entries(dnsOverrides ?? {})) {
    const host = normalizeHost(input);
    if (!Array.isArray(values) || !values.length || values.some(value => !net.isIP(value))) {
      throw new TypeError('DNS overrides require nonempty arrays of IP addresses');
    }
    if (overrides.has(host)) throw new TypeError('Duplicate normalized DNS override');
    overrides.set(
      host,
      values.map(address => ({ address: normalizeHost(address), family: net.isIP(address) as 4 | 6 })),
    );
  }
  return overrides;
}

export function pinnedLookup(addresses: readonly ResolvedAddress[]): NonNullable<net.TcpNetConnectOpts['lookup']> {
  return ((_host: string, options: { family?: number; all?: boolean }, callback: (...args: any[]) => void) => {
    const candidates = options.family ? addresses.filter(item => item.family === options.family) : addresses;
    if (!candidates.length) {
      callback(new Error('No allowed address for this family'));
      return;
    }
    if (options.all) callback(null, candidates);
    else callback(null, candidates[0]!.address, candidates[0]!.family);
  }) as NonNullable<net.TcpNetConnectOpts['lookup']>;
}

function isIpOrCidrPattern(pattern: string): boolean {
  if (pattern === '*') return false;
  const [address] = pattern.split('/');
  return net.isIP(address) !== 0;
}

export function createPolicy({ allow, deny = [], allowPrivate = false }: PolicyOptions = {}) {
  const allowed = allow?.map(compile);
  const allowedIpMatchers = allow?.filter(isIpOrCidrPattern).map(compile) ?? [];
  const denied = deny.map(compile);
  const active = allowed !== undefined || denied.length > 0;
  // When allow is present and contains NO IP/CIDR rules (only domain/wildcard patterns),
  // reject non-matching domains BEFORE calling host dns.lookup() to prevent DNS exfiltration.
  const canPrecheckDomainAllow =
    allowed !== undefined && allow !== undefined && !allow.some(isIpOrCidrPattern);
  const matches = (rules: readonly Matcher[] | undefined, host: string) =>
    rules?.some(rule => rule(host)) ?? false;

  const isPrivateBlocked = (ip: string) =>
    !allowPrivate && matches(defaultPrivateMatchers, ip) && !matches(allowedIpMatchers, ip);

  const checkHost = (host: string) => {
    if (matches(denied, host)) throw deniedError();
    if (net.isIP(host)) {
      if (isPrivateBlocked(host)) throw deniedError();
      if (active && !matches(allowed, host)) throw deniedError();
    }
  };

  const checkDomainBeforeDns = (host: string) => {
    checkHost(host);
    if (!net.isIP(host) && canPrecheckDomainAllow && !matches(allowed, host)) {
      throw deniedError();
    }
  };

  return {
    checkHost,
    checkDomainBeforeDns,
    select(
      host: string,
      addresses: readonly { address: string }[],
      options?: { isDnsOverride?: boolean },
    ): ResolvedAddress[] {
      checkHost(host);
      const skipDefaultPrivate = options?.isDnsOverride === true;
      const candidates = addresses
        .map(({ address }): ResolvedAddress => {
          if (!net.isIP(address)) throw new TypeError('Resolver must return IP addresses');
          address = normalizeHost(address);
          return { address, family: net.isIP(address) as 4 | 6 };
        })
        .filter(
          ({ address }) =>
            !matches(denied, address) &&
            (skipDefaultPrivate || !isPrivateBlocked(address)) &&
            (allowed === undefined || matches(allowed, host) || matches(allowed, address)),
        );
      if (!candidates.length) throw deniedError();
      return candidates;
    },
  };
}

export function normalizeHost(input: string): string {
  if (typeof input !== 'string') throw new TypeError('Invalid hostname');
  if (net.isIP(input) === 6) return new URL(`http://[${input}]/`).hostname.slice(1, -1);
  if (net.isIP(input)) return input;
  const host = domainToASCII(input.replace(/\.$/, '').toLowerCase());
  if (
    !host ||
    host.length > 253 ||
    !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    throw new TypeError('Invalid hostname');
  }
  return host;
}

/** Secret scopes intentionally accept domains, never literal IPs or CIDRs. */
export function compileDomainPattern(pattern: string): Matcher {
  if (typeof pattern !== 'string') throw new TypeError('Domain rules must be strings');
  if (pattern === '*') return host => net.isIP(host) === 0;
  const wildcard = pattern.startsWith('*.');
  const domain = normalizeHost(wildcard ? pattern.slice(2) : pattern);
  if (net.isIP(domain)) throw new TypeError('Secret hosts must be domains');
  return host => !net.isIP(host) && (wildcard ? host.endsWith(`.${domain}`) : host === domain);
}

function compile(pattern: string): Matcher {
  if (typeof pattern !== 'string') throw new TypeError('Policy entries must be strings');
  if (pattern === '*') return () => true;
  const [address, prefix, extra] = pattern.split('/');
  const family = net.isIP(address);
  if (!family) {
    if (prefix !== undefined) throw new TypeError('Invalid CIDR');
    return compileDomainPattern(pattern);
  }
  const bits = family === 4 ? 32 : 128;
  const length = prefix === undefined ? bits : Number(prefix);
  if (
    extra !== undefined ||
    (prefix !== undefined && !/^\d+$/.test(prefix)) ||
    !Number.isInteger(length) ||
    length < 0 ||
    length > bits
  ) {
    throw new TypeError('Invalid CIDR');
  }
  const list = new net.BlockList();
  list.addSubnet(address, length, family === 4 ? 'ipv4' : 'ipv6');
  return host => net.isIP(host) !== 0 && list.check(host, net.isIP(host) === 4 ? 'ipv4' : 'ipv6');
}

function deniedError(): Error {
  return Object.assign(new Error('Network policy denied host'), { code: 'EPERM' });
}
