import { lookup } from 'node:dns/promises'

import type {
	HttpCircuitBreakerOptions,
	HttpClientDefaults,
	HttpClientOptions,
	HttpDispatcher,
	HttpHostLookup,
	HttpIdempotencyOptions,
	HttpLogPath,
	HttpMethod,
	HttpRetryOptions,
} from '@/http.types.js'

/** Budget of one attempt when nothing sets it. */
export const DEFAULT_TIMEOUT = 10_000

/** Silence allowed between two chunks of a `stream` body when nothing sets it. */
export const DEFAULT_STREAM_IDLE_TIMEOUT = 30_000

/** Schemes an absolute URL may use when `protocols` is not set. */
const DEFAULT_PROTOCOLS: readonly ('http' | 'https')[] = [
	'https',
]

/**
 * A host entry as `URL.hostname` spells it — lower-cased, an IDN in punycode,
 * no trailing dot — so `allowHosts: ['münchen.de']` matches
 * `https://münchen.de/`. The `*.` of a wildcard is kept. An entry with a
 * port, a path or anything else that is not a bare name is kept as is, for
 * the boot check to refuse: parsing it would drop the port silently.
 */
function toAsciiHost(entry: string): string {
	const wildcard = entry.startsWith('*.')
	const host = wildcard ? entry.slice(2) : entry

	if (host === '') {
		return entry
	}

	const isNotBareName = /[\s:/?#@[\]*\\]/.test(host)

	if (isNotBareName) {
		return entry
	}

	try {
		const ascii = new URL(`http://${host}`).hostname.replace(/\.$/, '')

		return `${wildcard ? '*.' : ''}${ascii}`
	} catch {
		return entry
	}
}

/** Every address of a host, as the OS resolver gives them. */
const systemLookup: HttpHostLookup = async (hostname) =>
	(
		await lookup(hostname, {
			all: true,
		})
	).map(({ address }) => address)

/** The idempotent methods (RFC 9110) — retried unless a client says otherwise. */
export const DEFAULT_RETRY_METHODS: readonly HttpMethod[] = [
	'GET',
	'HEAD',
	'PUT',
	'DELETE',
]

/** Methods whose retry duplicates the effect unless the provider dedupes it. */
const NON_IDEMPOTENT_METHODS: readonly HttpMethod[] = [
	'PATCH',
	'POST',
]

/** A client's options after `defaults` → `forFeature` options precedence. */
export type ResolvedClientOptions = {
	absoluteUrls?: ResolvedAbsoluteUrls
	accept: readonly number[]
	baseUrl?: string
	circuitBreaker: HttpCircuitBreakerOptions | false
	dispatcher?: HttpDispatcher
	headers: Record<string, string>
	idempotency?: HttpIdempotencyOptions
	logPath: HttpLogPath
	name: string
	retry:
		| (Omit<HttpRetryOptions, 'methods'> & {
				methods: readonly HttpMethod[]
		  })
		| false
	streamIdleTimeout: number
	timeout: number
}

/** A client's `absoluteUrls` with its defaults applied. */
export type ResolvedAbsoluteUrls = {
	/** Lower-cased; `*.example.com` entries match subdomains only. */
	allowHosts?: readonly string[]
	blockPrivateHosts: boolean
	lookup: HttpHostLookup
	/** With the colon, as `URL.protocol` reads: `'https:'`. */
	protocols: readonly string[]
}

/**
 * Merges two levels of a section: `false` at the more specific level wins
 * outright; an object is merged key by key over the less specific one.
 */
function mergeSection<T extends object>(
	base: T | false | undefined,
	override: T | false | undefined,
): T | false {
	if (override === false) {
		return false
	}

	if (override === undefined) {
		return base === undefined ? ({} as T) : base
	}

	return {
		...(base || {}),
		...override,
	} as T
}

/** Header names compare case-insensitively; store them lower-cased. */
export function normalizeHeaders(
	headers: Record<string, string> | undefined,
): Record<string, string> {
	const normalized: Record<string, string> = {}

	for (const [name, value] of Object.entries(headers ?? {})) {
		normalized[name.toLowerCase()] = value
	}

	return normalized
}

/**
 * Refuses a `baseUrl` that is not absolute, or that carries credentials
 * (`https://user:pw@host`): fetch rejects such a URL on every call, quoting
 * it — password included. Credentials go in `headers`. The URL itself is never
 * quoted here, for the same reason.
 */
export function assertBaseUrl(name: string, baseUrl: string): void {
	let url: URL

	try {
		url = new URL(baseUrl)
	} catch {
		throw new Error(
			`[HttpModule] client '${name}' has a baseUrl that is not an absolute URL`,
		)
	}

	if (url.username !== '' || url.password !== '') {
		throw new Error(
			`[HttpModule] client '${name}' has credentials in its baseUrl (user:password@) — send them in headers`,
		)
	}
}

/** Applies `defaults` → the client's `forFeature` options, for one client. */
export function resolveClientOptions(
	name: string,
	client: HttpClientOptions,
	defaults: HttpClientDefaults = {},
): ResolvedClientOptions {
	const retry = mergeSection<HttpRetryOptions>(defaults.retry, client.retry)
	const absolute = client.absoluteUrls

	return {
		...(absolute && {
			absoluteUrls: {
				...(absolute.allowHosts && {
					allowHosts: absolute.allowHosts.map(toAsciiHost),
				}),
				blockPrivateHosts: absolute.blockPrivateHosts ?? true,
				lookup: absolute.lookup ?? systemLookup,
				protocols: (absolute.protocols ?? DEFAULT_PROTOCOLS).map(
					(protocol) => `${protocol.toLowerCase()}:`,
				),
			},
		}),
		accept: client.accept ?? [],
		...(client.baseUrl !== undefined && {
			baseUrl: client.baseUrl.replace(/\/+$/, ''),
		}),
		circuitBreaker: mergeSection<HttpCircuitBreakerOptions>(
			defaults.circuitBreaker,
			client.circuitBreaker,
		),
		dispatcher: client.dispatcher ?? defaults.dispatcher,
		headers: {
			...normalizeHeaders(defaults.headers),
			...normalizeHeaders(client.headers),
		},
		idempotency: client.idempotency,
		logPath: client.logPath ?? true,
		name,
		retry:
			retry === false
				? false
				: {
						...retry,
						methods: (retry.methods ?? DEFAULT_RETRY_METHODS).map(
							(method) => method.toUpperCase() as HttpMethod,
						),
					},
		streamIdleTimeout:
			client.streamIdleTimeout ??
			defaults.streamIdleTimeout ??
			DEFAULT_STREAM_IDLE_TIMEOUT,
		timeout: client.timeout ?? defaults.timeout ?? DEFAULT_TIMEOUT,
	}
}

/**
 * Refuses an `absoluteUrls` that would let nothing — or anything — through:
 * an empty or unknown `protocols`, an empty `allowHosts` or a blank entry.
 * A client needs a `baseUrl`, `absoluteUrls`, or both.
 */
export function assertAbsoluteUrls(client: ResolvedClientOptions): void {
	const absolute = client.absoluteUrls

	if (!absolute) {
		if (client.baseUrl === undefined) {
			throw new Error(
				`[HttpModule] client '${client.name}' has neither baseUrl nor absoluteUrls — set one`,
			)
		}

		return
	}

	const protocols = absolute.protocols

	let hasInvalidProtocols = protocols.length === 0

	if (!hasInvalidProtocols) {
		hasInvalidProtocols = protocols.some(
			(protocol) => protocol !== 'http:' && protocol !== 'https:',
		)
	}

	if (hasInvalidProtocols) {
		throw new Error(
			`[HttpModule] client '${client.name}' has absoluteUrls.protocols that is empty or not 'http'/'https'`,
		)
	}

	const hosts = absolute.allowHosts

	let hasInvalidHosts = false

	if (hosts !== undefined) {
		hasInvalidHosts = hosts.length === 0

		if (!hasInvalidHosts) {
			hasInvalidHosts = hosts.some((host) => {
				const isBareHost = /^(\*\.)?[a-z\d-]+(\.[a-z\d-]+)*$/.test(host)

				return !isBareHost
			})
		}
	}

	if (hasInvalidHosts) {
		throw new Error(
			`[HttpModule] client '${client.name}' has absoluteUrls.allowHosts that is empty or holds an entry that is not a bare host or '*.host' (no port, path or scheme) — omit it to allow any public host`,
		)
	}
}

/**
 * Refuses a client that would retry a mutation blind.
 *
 * Retrying `POST`/`PATCH` is only safe when the provider dedupes by an
 * idempotency key; without one a lost response becomes a second charge. The
 * config has to say which: `idempotency` (the provider takes a key) or
 * `unsafe: true` (it takes none, and the risk is accepted in plain sight).
 */
export function assertSafeRetry(client: ResolvedClientOptions): void {
	if (client.retry === false || client.retry.unsafe === true) {
		return
	}

	if (client.idempotency) {
		return
	}

	const unsafe = client.retry.methods.filter((method) =>
		NON_IDEMPOTENT_METHODS.includes(method),
	)

	if (unsafe.length > 0) {
		throw new Error(
			`[HttpModule] client '${client.name}' retries ${unsafe.join(', ')} without idempotency — set idempotency ({ header, auto }) or retry.unsafe: true in its forFeature options`,
		)
	}
}

/**
 * Whether every entry of an `accept` list is a 4xx status. A 2xx is already
 * an answer, a 3xx is a redirect (fetch follows it on a `baseUrl` path, the
 * client on an absolute URL's GET; anywhere else it is `http.status`, not a
 * body to read), and a 5xx is a provider failure: accepted, it would close a
 * half-open circuit.
 */
export function isValidAccept(accept: readonly number[]): boolean {
	return accept.every((status) => {
		const isInteger = Number.isInteger(status)

		return isInteger && status >= 400 && status <= 499
	})
}

/** Refuses a client `accept` with anything but 4xx statuses, at boot. */
export function assertAccept(name: string, accept: readonly number[]): void {
	const isAcceptValid = isValidAccept(accept)

	if (!isAcceptValid) {
		throw new Error(
			`[HttpModule] client '${name}' has accept: [${accept.join(', ')}] — only 4xx statuses (400–499) can be accepted`,
		)
	}
}

/**
 * Refuses a `streamIdleTimeout` that is not a positive number: `0` would fail
 * every body that is not already buffered, at once.
 */
export function assertStreamIdleTimeout(client: ResolvedClientOptions): void {
	if (!(client.streamIdleTimeout > 0)) {
		throw new Error(
			`[HttpModule] client '${client.name}' has streamIdleTimeout: ${client.streamIdleTimeout} — set a positive number of milliseconds`,
		)
	}
}

/** Resolves and validates one client, at boot. */
export function resolveClient(
	name: string,
	client: HttpClientOptions,
	defaults?: HttpClientDefaults,
): ResolvedClientOptions {
	const resolved = resolveClientOptions(name, client, defaults)

	assertAbsoluteUrls(resolved)
	assertStreamIdleTimeout(resolved)

	if (resolved.baseUrl !== undefined) {
		assertBaseUrl(name, resolved.baseUrl)
	}

	assertAccept(name, resolved.accept)
	assertSafeRetry(resolved)

	return resolved
}

/** Methods that change state, and so carry an idempotency key when `auto`. */
export function isMutation(method: HttpMethod): boolean {
	return !(
		[
			'GET',
			'HEAD',
			'OPTIONS',
		] as HttpMethod[]
	).includes(method)
}

/** Whether retrying this method is a duplicate-effect risk. */
export function isNonIdempotent(method: HttpMethod): boolean {
	return NON_IDEMPOTENT_METHODS.includes(method)
}
