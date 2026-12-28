import { isLogged } from '@turystack/exceptions'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	HttpInvalidRequestError,
	HttpStatusError,
	HttpUnreachableError,
	HttpUrlNotAllowedError,
} from '@/http.errors.js'
import type {
	HttpAbsoluteUrlOptions,
	HttpClientOptions,
	HttpLogger,
} from '@/http.types.js'
import { isAbsoluteUrl, isPrivateAddress } from '@/http.url.js'
import { createHttpTestingModule, type HttpTestingModule } from '@/testing.js'

/** A logger that keeps every line, by level. */
function captureLogger() {
	const lines: {
		args: Record<string, unknown>
		level: 'error' | 'info' | 'warn'
		message: string
	}[] = []
	const push =
		(level: 'error' | 'info' | 'warn') => (message: string, args?: unknown) =>
			lines.push({
				args: args as Record<string, unknown>,
				level,
				message,
			})
	const logger: HttpLogger = {
		error: push('error'),
		info: push('info'),
		warn: push('warn'),
	}

	return {
		lines,
		logger,
	}
}

const SIGNED =
	'https://bucket.s3.amazonaws.test/org_1/file.bin?X-Amz-Credential=AKIA_SECRET&X-Amz-Signature=SIG_SECRET'

let http: HttpTestingModule | undefined

afterEach(async () => {
	await http?.close()
	http = undefined
})

/** One client `signed` taking absolute URLs, with a captured log. */
function signedClient(
	absoluteUrls: HttpAbsoluteUrlOptions = {},
	options: Partial<HttpClientOptions> = {},
) {
	const { lines, logger } = captureLogger()

	http = createHttpTestingModule(
		{
			signed: {
				absoluteUrls,
				...options,
			},
		},
		{
			logger,
		},
	)

	return {
		client: http.client('signed'),
		lines,
		mock: http.mock('signed'),
	}
}

describe('isPrivateAddress', () => {
	it.each([
		'0.0.0.0',
		'10.1.2.3',
		'100.64.0.1',
		'127.0.0.1',
		'169.254.169.254',
		'172.16.0.1',
		'172.31.255.255',
		'192.0.0.170',
		'192.168.1.1',
		'198.18.0.1',
		'224.0.0.1',
		'255.255.255.255',
		'::',
		'::1',
		'::ffff:127.0.0.1',
		'::ffff:a9fe:a9fe',
		'64:ff9b::a00:1',
		'64:ff9b::10.0.0.1',
		'64:ff9b:1::1',
		'2002:a00:1::1',
		'fd00:ec2::254',
		'fe80::1%eth0',
		'ff02::1',
		'::ffff:0:7f00:1',
		'2001:0:4136:e378::1',
		'100::1',
		'64:ff9b::',
		'not-an-ip',
	])('refuses %s', (address) => {
		expect(isPrivateAddress(address)).toBe(true)
	})

	it.each([
		'8.8.8.8',
		'52.216.0.1',
		'172.32.0.1',
		'198.51.100.1',
		'2600:1f18::1',
		'::ffff:8.8.8.8',
		'64:ff9b::808:808',
	])('lets %s through', (address) => {
		expect(isPrivateAddress(address)).toBe(false)
	})
})

describe('isAbsoluteUrl', () => {
	it('reads scheme:// as absolute and a colon in a path as a path', () => {
		expect(isAbsoluteUrl('https://a.test/x')).toBe(true)
		expect(isAbsoluteUrl('HTTP://a.test')).toBe(true)
		expect(isAbsoluteUrl('/v1/x:batchGet')).toBe(false)
		expect(isAbsoluteUrl('customers:search')).toBe(false)
	})
})

describe('absolute URL: opt-in', () => {
	it('refuses an absolute URL on a client without absoluteUrls, nothing sent', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				stripe: {
					baseUrl: 'https://api.stripe.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('stripe').get('https://evil.test/x').reply(200, 'leaked')

		const error = await http
			.client('stripe')
			.get('https://evil.test/x?token=SECRET')
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpInvalidRequestError)
		expect(error).toMatchObject({
			cause: 'absolute_url',
		})
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
		expect(lines[0]?.args).toMatchObject({
			attempt: 0,
			cause: 'absolute_url',
			host: 'evil.test',
		})
		expect(lines[0]?.args.path).toBeUndefined()
		expect(JSON.stringify(lines)).not.toContain('SECRET')
	})

	it('refuses a path on a client with no baseUrl', async () => {
		const { client } = signedClient()

		await expect(client.get('/relative')).rejects.toMatchObject({
			cause: 'base_url_missing',
			code: 'http.invalid_request',
		})
	})

	it('refuses an unreadable absolute URL as invalid_url', async () => {
		const { client } = signedClient()

		await expect(client.get('https://[bad/x')).rejects.toMatchObject({
			cause: 'invalid_url',
		})
	})

	it('takes paths and absolute URLs on a client with both', async () => {
		const { client, mock } = signedClient(
			{},
			{
				baseUrl: 'https://api.storage.test',
			},
		)

		mock.get('/health').reply(200, 'ok')
		mock.get('https://cdn.test/a.png').reply(200, 'png')

		await expect(client.get('/health')).resolves.toMatchObject({
			data: 'ok',
		})
		await expect(client.get('https://cdn.test/a.png')).resolves.toMatchObject({
			data: 'png',
		})
	})
})

describe('absolute URL: the guard', () => {
	it.each([
		'https://127.0.0.1/x',
		'https://10.0.0.5/x',
		'https://169.254.169.254/latest/meta-data/',
		'https://[::1]/x',
		'https://[::ffff:127.0.0.1]/x',
		'https://[fd00:ec2::254]/x',
		'https://localhost/x',
		'https://api.localhost/x',
		'https://0x7f.1/x',
		'https://2130706433/x',
	])('refuses %s as private_host, nothing sent', async (url) => {
		const { client, lines } = signedClient()
		const origin = new URL(url).origin

		http?.agent.get(origin).intercept({
			method: 'GET',
			path: () => true,
		})
		const error = await client.get(url).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpUrlNotAllowedError)
		expect(error).toMatchObject({
			cause: 'private_host',
			code: 'http.url_not_allowed',
			message: 'The URL of the external resource is not allowed.',
			statusCode: 422,
		})
		expect(isLogged(error)).toBe(true)
		expect(lines[0]).toMatchObject({
			args: {
				cause: 'private_host',
				error: 'http.url_not_allowed',
			},
			level: 'warn',
		})
	})

	it('refuses a name that resolves to a private address, any one of them', async () => {
		const { client, mock } = signedClient({
			lookup: async () => [
				'52.216.0.1',
				'10.0.0.1',
			],
		})

		mock.get('https://rebind.test/x').reply(200, 'internal')

		await expect(client.get('https://rebind.test/x')).rejects.toMatchObject({
			cause: 'private_host',
		})
		expect(http?.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('resolves the name again on every attempt', async () => {
		const lookup = vi.fn(async () => [
			'52.216.0.1',
		])
		const { client, mock } = signedClient({
			lookup,
		})

		mock.get('https://files.test/x').reply(503, '')
		mock.get('https://files.test/x').reply(200, 'ok')

		await client.get('https://files.test/x')

		expect(lookup).toHaveBeenCalledTimes(2)
		expect(lookup).toHaveBeenCalledWith('files.test')
	})

	it('fails a name that does not resolve with http.unreachable and its code', async () => {
		const { client } = signedClient(
			{
				lookup: async () => {
					throw Object.assign(new Error('getaddrinfo ENOTFOUND nope.test'), {
						code: 'ENOTFOUND',
					})
				},
			},
			{
				retry: false,
			},
		)
		const error = await client
			.get('https://nope.test/x')
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpUnreachableError)
		expect(error).toMatchObject({
			cause: 'ENOTFOUND',
		})
	})

	it('fails a name with no address as ENOTFOUND', async () => {
		const { client } = signedClient(
			{
				lookup: async () => [],
			},
			{
				retry: false,
			},
		)

		await expect(client.get('https://empty.test/x')).rejects.toMatchObject({
			cause: 'ENOTFOUND',
			code: 'http.unreachable',
		})
	})

	it('refuses http unless protocols lists it', async () => {
		const strict = signedClient()

		await expect(
			strict.client.get('http://files.test/x'),
		).rejects.toMatchObject({
			cause: 'protocol',
			code: 'http.url_not_allowed',
		})

		await http?.close()

		const loose = signedClient({
			protocols: [
				'http',
				'https',
			],
		})

		loose.mock.get('http://files.test/x').reply(200, 'ok')
		await expect(
			loose.client.get('http://files.test/x'),
		).resolves.toMatchObject({
			data: 'ok',
		})
	})

	it('refuses credentials in the URL without logging them', async () => {
		const { client, lines } = signedClient()

		await expect(
			client.get('https://user:PW_SECRET@files.test/x'),
		).rejects.toMatchObject({
			cause: 'credentials',
		})
		expect(JSON.stringify(lines)).not.toContain('PW_SECRET')
	})

	it('holds the URL to allowHosts — exact names and *.subdomains', async () => {
		const { client, mock } = signedClient({
			allowHosts: [
				'files.partner.test',
				'*.s3.amazonaws.test',
			],
		})

		mock.get('https://files.partner.test/a').reply(200, 'a')
		mock.get('https://bucket.s3.amazonaws.test/b').reply(200, 'b')

		await expect(
			client.get('https://files.partner.test/a'),
		).resolves.toMatchObject({
			data: 'a',
		})
		await expect(
			client.get('https://bucket.s3.amazonaws.test/b'),
		).resolves.toMatchObject({
			data: 'b',
		})
		await expect(
			client.get('https://s3.amazonaws.test/c'),
		).rejects.toMatchObject({
			cause: 'host',
		})
		await expect(client.get('https://other.test/d')).rejects.toMatchObject({
			cause: 'host',
		})
	})

	it('lets a private host through with blockPrivateHosts: false', async () => {
		const { client, mock } = signedClient({
			blockPrivateHosts: false,
			protocols: [
				'http',
			],
		})

		mock.get('http://127.0.0.1:9000/bucket/key').reply(200, 'minio')

		await expect(
			client.get('http://127.0.0.1:9000/bucket/key'),
		).resolves.toMatchObject({
			data: 'minio',
		})
	})
})

describe('absolute URL: redirects', () => {
	it('follows a redirect to a public host, dropping headers but the safe ones', async () => {
		const { client, mock } = signedClient(
			{},
			{
				headers: {
					'x-api-key': 'KEY_SECRET',
				},
			},
		)
		let seen: Record<string, string> = {}

		mock.get('https://share.test/f').reply(302, '', {
			headers: {
				location: 'https://cdn.test/real?sig=1',
			},
		})
		mock.get('https://cdn.test/real?sig=1').reply(206, (options) => {
			seen = options.headers as Record<string, string>

			return 'part'
		})

		const response = await client.stream('https://share.test/f', {
			headers: {
				Range: 'bytes=0-3',
			},
		})

		expect(response.status).toBe(206)
		expect(seen.range).toBe('bytes=0-3')
		expect(seen['x-api-key']).toBeUndefined()
	})

	it('refuses a redirect to a private host', async () => {
		const { client, mock } = signedClient()

		mock.get('https://share.test/f').reply(302, '', {
			headers: {
				location: 'http://169.254.169.254/latest/meta-data/',
			},
		})

		await expect(client.stream('https://share.test/f')).rejects.toMatchObject({
			code: 'http.url_not_allowed',
		})
	})

	it('refuses a redirect to a name that resolves privately', async () => {
		const { client, mock } = signedClient({
			lookup: async (hostname) =>
				hostname === 'internal.test'
					? [
							'192.168.0.10',
						]
					: [
							'52.216.0.1',
						],
		})

		mock.get('https://share.test/f').reply(301, '', {
			headers: {
				location: 'https://internal.test/admin',
			},
		})

		await expect(client.get('https://share.test/f')).rejects.toMatchObject({
			cause: 'private_host',
		})
	})

	it('follows a relative Location on the same origin', async () => {
		const { client, mock } = signedClient()

		mock.get('https://share.test/f').reply(302, '', {
			headers: {
				location: '/real',
			},
		})
		mock.get('https://share.test/real').reply(200, 'here')

		await expect(client.get('https://share.test/f')).resolves.toMatchObject({
			data: 'here',
		})
	})

	it.each([
		[
			'//169.254.169.254/latest/meta-data/',
			'private_host',
		],
		[
			'https://user:PW_SECRET@cdn.test/x',
			'credentials',
		],
		[
			'http://cdn.test/x',
			'protocol',
		],
	])('refuses a redirect to %s as %s', async (location, cause) => {
		const { client, lines, mock } = signedClient()

		mock.get('https://share.test/f').reply(302, '', {
			headers: {
				location,
			},
		})

		await expect(client.get('https://share.test/f')).rejects.toMatchObject({
			cause,
			code: 'http.url_not_allowed',
		})
		expect(JSON.stringify(lines)).not.toContain('PW_SECRET')
	})

	it('stops after five hops with the 3xx as http.status', async () => {
		const { client, mock } = signedClient(
			{},
			{
				retry: false,
			},
		)

		mock
			.get('https://loop.test/x')
			.reply(302, '', {
				headers: {
					location: 'https://loop.test/x',
				},
			})
			.times(6)

		await expect(client.get('https://loop.test/x')).rejects.toMatchObject({
			code: 'http.status',
			status: 302,
		})
		expect(http?.agent.pendingInterceptors()).toHaveLength(0)
	})

	it('does not follow a redirect on PUT', async () => {
		const { client, mock } = signedClient(
			{},
			{
				retry: false,
			},
		)

		mock.put('https://bucket.test/part').reply(307, '', {
			headers: {
				location: 'https://elsewhere.test/part',
			},
		})

		const error = await client
			.put('https://bucket.test/part', {
				body: new Uint8Array(4),
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpStatusError)
		expect(error).toMatchObject({
			status: 307,
		})
	})
})

describe('absolute URL: circuits per origin', () => {
	it('opens the circuit of a dead origin and leaves the others closed', async () => {
		const { client, lines, mock } = signedClient(
			{},
			{
				circuitBreaker: {
					failureThreshold: 1,
					resetTimeout: 60_000,
				},
				retry: false,
			},
		)

		mock.get('https://dead.test/x').reply(500, '')
		mock.get('https://bucket.test/y').reply(200, 'fine')

		await expect(client.get('https://dead.test/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		await expect(client.get('https://dead.test/x')).rejects.toMatchObject({
			code: 'http.circuit_open',
		})
		await expect(client.get('https://bucket.test/y')).resolves.toMatchObject({
			data: 'fine',
		})
		expect(client.circuitState('https://dead.test')).toBe('open')
		expect(client.circuitState('https://bucket.test')).toBe('closed')
		expect(client.circuitState()).toBe('closed')
		expect(lines.find((line) => line.message === 'http circuit')).toEqual({
			args: {
				client: 'signed',
				from: 'closed',
				host: 'dead.test',
				state: 'open',
			},
			level: 'warn',
			message: 'http circuit',
		})
	})

	it('keeps names that do not resolve from cutting off a healthy origin', async () => {
		const { client, mock } = signedClient(
			{
				lookup: async (hostname) =>
					hostname === 'bucket.test'
						? [
								'52.216.0.1',
							]
						: [],
			},
			{
				circuitBreaker: {
					failureThreshold: 1,
				},
				retry: false,
			},
		)

		mock.get('https://bucket.test/y').reply(200, 'fine')

		for (const host of [
			'a.test',
			'b.test',
			'c.test',
		]) {
			await expect(client.get(`https://${host}/x`)).rejects.toMatchObject({
				code: 'http.unreachable',
			})
		}

		await expect(client.get('https://bucket.test/y')).resolves.toMatchObject({
			data: 'fine',
		})
	})
})

describe('absolute URL: the log line', () => {
	it('records the host and no path by default, never the signed query', async () => {
		const { client, lines, mock } = signedClient()

		mock.get(SIGNED).reply(200, 'body')
		mock.get(SIGNED).reply(403, '')

		await client.get(SIGNED)
		await client.get(SIGNED).catch(() => undefined)

		expect(lines.map((line) => line.args)).toEqual([
			expect.objectContaining({
				host: 'bucket.s3.amazonaws.test',
				status: 200,
			}),
			expect.objectContaining({
				error: 'http.status',
				host: 'bucket.s3.amazonaws.test',
				status: 403,
			}),
		])
		expect(lines.map((line) => line.args.path)).toEqual([
			undefined,
			undefined,
		])
		expect(JSON.stringify(lines)).not.toMatch(/SECRET|X-Amz/)
	})

	it('logs the path through a logPath function, still without the query', async () => {
		const { client, lines, mock } = signedClient(
			{},
			{
				logPath: (path) => path.replace(/^\/[^/]+/, '/:org'),
			},
		)

		mock.get(SIGNED).reply(200, 'body')

		await client.get(SIGNED)

		expect(lines[0]?.args.path).toBe('/:org/file.bin')
		expect(JSON.stringify(lines)).not.toMatch(/SECRET|X-Amz/)
	})

	it('keeps the query out of a stream line too, and honours route', async () => {
		const { client, lines, mock } = signedClient()

		mock.get(SIGNED).reply(200, 'body')

		const response = await client.stream(SIGNED, {
			route: '/:org/:file',
		})

		await response.body.cancel()

		expect(lines.map((line) => line.args.path)).toEqual([
			'/:org/:file',
			'/:org/:file',
		])
		expect(JSON.stringify(lines)).not.toMatch(/SECRET|X-Amz/)
	})

	it('appends a call query after the signed one, leaving it intact', async () => {
		const { client, mock } = signedClient()

		// The interceptor matches only the exact path and query.
		mock.get(`${SIGNED}&response-content-type=text%2Fcsv`).reply(200, 'ok')

		await expect(
			client.get(SIGNED, {
				query: {
					'response-content-type': 'text/csv',
				},
			}),
		).resolves.toMatchObject({
			data: 'ok',
		})
	})
})

describe('absolute URL: PUT of a binary part', () => {
	it('sends the bytes, retries a 503 with the same bytes, returns the ETag', async () => {
		const { client, lines, mock } = signedClient()
		const part = new Uint8Array(8 * 1024 * 1024).fill(7)
		const sizes: number[] = []
		const url =
			'https://bucket.s3.amazonaws.test/org_1/file.bin?partNumber=3&uploadId=UP&X-Amz-Signature=SIG_SECRET'

		mock.put(url).reply(503, (options) => {
			sizes.push((options.body as Uint8Array).byteLength)

			return ''
		})
		mock.put(url).reply(
			200,
			(options) => {
				sizes.push((options.body as Uint8Array).byteLength)

				return ''
			},
			{
				headers: {
					etag: '"9b2cf535f27731c974343645a3985328"',
				},
			},
		)

		const response = await client.put(url, {
			body: part,
		})

		expect(response.status).toBe(200)
		expect(response.data).toBeUndefined()
		expect(response.headers.get('etag')).toBe(
			'"9b2cf535f27731c974343645a3985328"',
		)
		expect(sizes).toEqual([
			part.byteLength,
			part.byteLength,
		])
		expect(lines[0]?.args).toMatchObject({
			attempt: 2,
			method: 'PUT',
			status: 200,
		})
		expect(JSON.stringify(lines)).not.toContain('SIG_SECRET')
	})
})

describe('allowHosts spelling', () => {
	it('matches an IDN entry against the punycode host', async () => {
		const { client, mock } = signedClient({
			allowHosts: [
				'münchen.test',
			],
		})

		mock.get('https://xn--mnchen-3ya.test/x').reply(200, 'ok')

		await expect(client.get('https://münchen.test/x')).resolves.toMatchObject({
			data: 'ok',
		})
	})
})

describe('testing: absolute URLs', () => {
	it('refuses a relative mock on a client with no baseUrl', () => {
		signedClient()

		expect(() => http?.mock('signed').get('/x')).toThrow(
			"[createHttpTestingModule] client 'signed' has no baseUrl — mock it with an absolute URL",
		)
	})
})
