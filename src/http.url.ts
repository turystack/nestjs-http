import { BlockList, isIP } from 'node:net'

import type { HttpUrlNotAllowedCause } from '@/http.errors.js'
import type { ResolvedAbsoluteUrls } from '@/http.options.js'

/**
 * `scheme://…` — an absolute URL. A path such as `customers:search` has a
 * colon but no `//`, and stays a path under the `baseUrl`.
 */
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:\/\//i

/**
 * Addresses no absolute URL may reach while `blockPrivateHosts` is on:
 * this host, the private networks, link-local (where the cloud metadata
 * endpoint lives, 169.254.169.254 and fd00:ec2::254), CGNAT, multicast and
 * the reserved ranges. An IPv4-mapped IPv6 address (`::ffff:10.0.0.1`) is
 * checked against the IPv4 rules by `BlockList` itself.
 */
const PRIVATE = new BlockList()

/** IPv4 ranges, CIDR. */
const PRIVATE_IPV4 = [
	'0.0.0.0/8',
	'10.0.0.0/8',
	'100.64.0.0/10',
	'127.0.0.0/8',
	'169.254.0.0/16',
	'172.16.0.0/12',
	'192.0.0.0/24',
	'192.168.0.0/16',
	'198.18.0.0/15',
	'224.0.0.0/4',
	'240.0.0.0/4',
]

/**
 * IPv6 ranges, CIDR: unspecified, loopback and the IPv4-compatible block
 * (`::/96`); IPv4-translated (`::ffff:0:a.b.c.d`, SIIT); discard-only
 * (`100::/64`); NAT64 for local use (the well-known `64:ff9b::/96` is decoded
 * instead, below); Teredo and 6to4, which embed an IPv4 address of any kind;
 * unique local (`fd00:ec2::254` among them), site-local, link-local,
 * multicast.
 */
const PRIVATE_IPV6 = [
	'::/96',
	'::ffff:0:0:0/96',
	'100::/64',
	'64:ff9b:1::/48',
	'2001::/32',
	'2002::/16',
	'fc00::/7',
	'fec0::/10',
	'fe80::/10',
	'ff00::/8',
]

for (const [family, ranges] of [
	[
		'ipv4',
		PRIVATE_IPV4,
	],
	[
		'ipv6',
		PRIVATE_IPV6,
	],
] as const) {
	for (const range of ranges) {
		const [network, prefix] = range.split('/') as [
			string,
			string,
		]

		PRIVATE.addSubnet(network, Number(prefix), family)
	}
}

/** Whether `path` is an absolute URL rather than a path under `baseUrl`. */
export function isAbsoluteUrl(path: string): boolean {
	return ABSOLUTE_URL.test(path)
}

/** The host a URL names, without IPv6 brackets or a trailing dot. */
export function hostnameOf(url: URL): string {
	return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

/**
 * The IPv4 address a NAT64 address (`64:ff9b::a00:1`) carries. A DNS64
 * resolver hands one out for every IPv4-only host, so the range is not
 * refused whole: the address inside it is what gets checked.
 */
function nat64Inner(address: string): string | undefined {
	const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1)

	if (canonical === '64:ff9b::') {
		return '0.0.0.0'
	}

	const match = /^64:ff9b::(?:([\da-f]{1,4}):)?([\da-f]{1,4})$/.exec(canonical)

	if (!match) {
		return undefined
	}

	const high = Number.parseInt(match[1] ?? '0', 16)
	const low = Number.parseInt(match[2] as string, 16)

	return [
		high >> 8,
		high & 0xff,
		low >> 8,
		low & 0xff,
	].join('.')
}

/**
 * Whether an address is one an absolute URL may not reach. Anything that
 * does not read as an IP address is refused too: the check never lets an
 * address through by failing to understand it.
 */
export function isPrivateAddress(address: string): boolean {
	// A zone id (`fe80::1%eth0`) only says which interface; the address decides.
	const bare = address.split('%')[0] as string
	const family = isIP(bare)

	if (family === 4) {
		return PRIVATE.check(bare, 'ipv4')
	}

	if (family !== 6) {
		return true
	}

	const isPrivateIpv6 = PRIVATE.check(bare, 'ipv6')

	if (isPrivateIpv6) {
		return true
	}

	const inner = nat64Inner(bare)

	if (inner === undefined) {
		return false
	}

	const isPrivateInner = PRIVATE.check(inner, 'ipv4')

	return isPrivateInner
}

/** `localhost` and its subdomains resolve to this host by definition. */
function isLocalName(hostname: string): boolean {
	const name = hostname.toLowerCase()

	if (name === 'localhost') {
		return true
	}

	const isLocalhostSubdomain = name.endsWith('.localhost')

	return isLocalhostSubdomain
}

/** An exact name, or `*.example.com` for its subdomains (not the apex). */
function isAllowedHost(hostname: string, allowHosts: readonly string[]) {
	const name = hostname.toLowerCase()

	return allowHosts.some((entry) => {
		const isWildcard = entry.startsWith('*.')

		return isWildcard ? name.endsWith(entry.slice(1)) : name === entry
	})
}

/**
 * Why a URL is refused by what it says alone — scheme, credentials, host
 * list, a literal private address or a local name — or `undefined`. A
 * hostname that resolves to a private address is caught later, by
 * `resolveHost`, before every attempt.
 */
export function refusalOf(
	url: URL,
	policy: ResolvedAbsoluteUrls,
): HttpUrlNotAllowedCause | undefined {
	const isAllowedProtocol = policy.protocols.includes(url.protocol)

	if (!isAllowedProtocol) {
		return 'protocol'
	}

	// fetch refuses such a URL quoting it, password and all.
	if (url.username !== '' || url.password !== '') {
		return 'credentials'
	}

	const hostname = hostnameOf(url)

	if (policy.allowHosts) {
		const isListedHost = isAllowedHost(hostname, policy.allowHosts)

		if (!isListedHost) {
			return 'host'
		}
	}

	if (!policy.blockPrivateHosts) {
		return undefined
	}

	const isIpLiteral = isIP(hostname) !== 0

	if (isIpLiteral) {
		const isPrivate = isPrivateAddress(hostname)

		return isPrivate ? 'private_host' : undefined
	}

	const isLocal = isLocalName(hostname)

	return isLocal ? 'private_host' : undefined
}

/**
 * What a hostname resolves to: `private` when any address is — one is
 * enough, fetch may connect to whichever the resolver returns first —,
 * `none` when it resolves to nothing, `public` otherwise. A literal IP, or
 * `blockPrivateHosts` off, is `public` here: `refusalOf` already decided it.
 * A resolver that rejects (`ENOTFOUND`) rejects this too.
 *
 * The check and the connection resolve the name separately: a DNS server
 * that answers a public address now and a private one a moment later
 * (rebinding) gets past it. See HTTP.md, "Absolute URLs".
 */
export async function resolveHost(
	url: URL,
	policy: ResolvedAbsoluteUrls,
): Promise<'none' | 'private' | 'public'> {
	const hostname = hostnameOf(url)

	if (!policy.blockPrivateHosts) {
		return 'public'
	}

	const isIpLiteral = isIP(hostname) !== 0

	if (isIpLiteral) {
		return 'public'
	}

	const addresses = await policy.lookup(hostname)

	if (addresses.length === 0) {
		return 'none'
	}

	const hasPrivateAddress = addresses.some(isPrivateAddress)

	return hasPrivateAddress ? 'private' : 'public'
}
