import { describe, expect, it } from 'vitest'

import {
	DEFAULT_STREAM_IDLE_TIMEOUT,
	DEFAULT_TIMEOUT,
	resolveClient,
	resolveClientOptions,
} from '@/http.options.js'

describe('resolveClientOptions', () => {
	it('applies defaults, then the client, key by key', () => {
		const resolved = resolveClientOptions(
			'stripe',
			{
				baseUrl: 'https://api.stripe.com/v1/',
				circuitBreaker: {
					resetTimeout: 60_000,
				},
				headers: {
					Authorization: 'Bearer client',
				},
				retry: {
					attempts: 2,
				},
				timeout: 10_000,
			},
			{
				circuitBreaker: {
					failureThreshold: 5,
					resetTimeout: 30_000,
				},
				headers: {
					authorization: 'Bearer defaults',
					'user-agent': 'turystack',
				},
				retry: {
					attempts: 3,
					backoff: 'fixed',
				},
				timeout: 5_000,
			},
		)

		expect(resolved).toEqual({
			accept: [],
			baseUrl: 'https://api.stripe.com/v1',
			circuitBreaker: {
				failureThreshold: 5,
				resetTimeout: 60_000,
			},
			dispatcher: undefined,
			headers: {
				authorization: 'Bearer client',
				'user-agent': 'turystack',
			},
			idempotency: undefined,
			logPath: true,
			name: 'stripe',
			retry: {
				attempts: 2,
				backoff: 'fixed',
				methods: [
					'GET',
					'HEAD',
					'PUT',
					'DELETE',
				],
			},
			streamIdleTimeout: DEFAULT_STREAM_IDLE_TIMEOUT,
			timeout: 10_000,
		})
	})

	it('takes streamIdleTimeout from the client, then the defaults', () => {
		expect(
			resolveClientOptions(
				'a',
				{
					baseUrl: 'https://a.test',
					streamIdleTimeout: 1_000,
				},
				{
					streamIdleTimeout: 2_000,
				},
			).streamIdleTimeout,
		).toBe(1_000)
		expect(
			resolveClientOptions(
				'a',
				{
					baseUrl: 'https://a.test',
				},
				{
					streamIdleTimeout: 2_000,
				},
			).streamIdleTimeout,
		).toBe(2_000)
	})

	it('resolves absoluteUrls with https only and private hosts blocked', () => {
		const resolved = resolveClientOptions('signed', {
			absoluteUrls: {
				allowHosts: [
					'*.S3.amazonaws.com',
				],
			},
		})

		expect(resolved.baseUrl).toBeUndefined()
		expect(resolved.absoluteUrls).toMatchObject({
			allowHosts: [
				'*.s3.amazonaws.com',
			],
			blockPrivateHosts: true,
			protocols: [
				'https:',
			],
		})
		expect(resolved.absoluteUrls?.lookup).toEqual(expect.any(Function))
	})

	it('falls back to the defaults, then to the package defaults', () => {
		expect(
			resolveClientOptions(
				'a',
				{
					baseUrl: 'https://a.test',
				},
				{
					timeout: 5_000,
				},
			).timeout,
		).toBe(5_000)
		expect(
			resolveClientOptions('a', {
				baseUrl: 'https://a.test',
			}).timeout,
		).toBe(DEFAULT_TIMEOUT)
	})

	it('lets a client disable what the defaults enable, and the reverse', () => {
		const disabled = resolveClientOptions(
			'a',
			{
				baseUrl: 'https://a.test',
				circuitBreaker: false,
				retry: false,
			},
			{
				circuitBreaker: {
					failureThreshold: 1,
				},
				retry: {
					attempts: 9,
				},
			},
		)
		const enabled = resolveClientOptions(
			'b',
			{
				baseUrl: 'https://b.test',
				retry: {
					attempts: 2,
				},
			},
			{
				retry: false,
			},
		)

		expect(disabled.retry).toBe(false)
		expect(disabled.circuitBreaker).toBe(false)
		expect(enabled.retry).toMatchObject({
			attempts: 2,
		})
	})
})

describe('resolveClient — the boot check', () => {
	it('fails a client that retries POST without idempotency', () => {
		expect(() =>
			resolveClient('partner', {
				baseUrl: 'https://partner.test',
				retry: {
					methods: [
						'GET',
						'POST',
					],
				},
			}),
		).toThrow(
			"[HttpModule] client 'partner' retries POST without idempotency — set idempotency ({ header, auto }) or retry.unsafe: true in its forFeature options",
		)
	})

	it('fails PATCH inherited from the defaults too', () => {
		expect(() =>
			resolveClient(
				'partner',
				{
					baseUrl: 'https://partner.test',
				},
				{
					retry: {
						methods: [
							'patch' as 'PATCH',
						],
					},
				},
			),
		).toThrow("client 'partner' retries PATCH")
	})

	it('accepts POST with idempotency', () => {
		const resolved = resolveClient('stripe', {
			baseUrl: 'https://api.stripe.com/v1',
			idempotency: {
				auto: true,
				header: 'Idempotency-Key',
			},
			retry: {
				methods: [
					'GET',
					'POST',
				],
			},
		})

		expect(resolved.retry).toMatchObject({
			methods: [
				'GET',
				'POST',
			],
		})
	})

	it('accepts POST without idempotency when unsafe: true', () => {
		expect(() =>
			resolveClient('partner_api', {
				baseUrl: 'https://partner.test',
				retry: {
					methods: [
						'GET',
						'POST',
					],
					unsafe: true,
				},
			}),
		).not.toThrow()
	})

	it('accepts any method list when retry is off', () => {
		expect(() =>
			resolveClient(
				'partner',
				{
					baseUrl: 'https://partner.test',
					retry: false,
				},
				{
					retry: {
						methods: [
							'POST',
						],
					},
				},
			),
		).not.toThrow()
	})
})

describe('resolveClient — the baseUrl check', () => {
	it('fails a baseUrl with credentials, without quoting them', () => {
		expect(() =>
			resolveClient('partner', {
				baseUrl: 'https://user:PW_SECRET@api.partner.test',
			}),
		).toThrow(
			"[HttpModule] client 'partner' has credentials in its baseUrl (user:password@) — send them in headers",
		)
	})

	it('fails a baseUrl that is not absolute', () => {
		expect(() =>
			resolveClient('partner', {
				baseUrl: '/v1',
			}),
		).toThrow(
			"[HttpModule] client 'partner' has a baseUrl that is not an absolute URL",
		)
	})
})

describe('resolveClient — the accept check', () => {
	it.each([
		[
			200,
		],
		[
			302,
		],
		[
			503,
		],
		[
			600,
		],
		[
			402.5,
		],
	])('fails a client that accepts %s', (status) => {
		expect(() =>
			resolveClient('stripe', {
				accept: [
					402,
					status,
				],
				baseUrl: 'https://api.stripe.test',
			}),
		).toThrow("client 'stripe' has accept: [402, ")
	})

	it('takes 4xx statuses', () => {
		expect(
			resolveClient('stripe', {
				accept: [
					400,
					402,
					499,
				],
				baseUrl: 'https://api.stripe.test',
			}).accept,
		).toEqual([
			400,
			402,
			499,
		])
	})
})

describe('resolveClient — the absoluteUrls check', () => {
	it('fails a client with neither baseUrl nor absoluteUrls', () => {
		expect(() => resolveClient('nothing', {})).toThrow(
			"[HttpModule] client 'nothing' has neither baseUrl nor absoluteUrls — set one",
		)
	})

	it('takes a client with absoluteUrls and no baseUrl', () => {
		expect(() =>
			resolveClient('signed', {
				absoluteUrls: {},
			}),
		).not.toThrow()
	})

	it.each([
		[
			[],
		],
		[
			[
				'ftp' as 'http',
			],
		],
	])('fails protocols %j', (protocols) => {
		expect(() =>
			resolveClient('signed', {
				absoluteUrls: {
					protocols,
				},
			}),
		).toThrow("client 'signed' has absoluteUrls.protocols")
	})

	it.each([
		[
			[],
		],
		[
			[
				'',
			],
		],
		[
			[
				'*',
			],
		],
		[
			[
				'a.test/path',
			],
		],
		[
			[
				'files.test:443',
			],
		],
		[
			[
				'https://files.test',
			],
		],
	])('fails allowHosts %j', (allowHosts) => {
		expect(() =>
			resolveClient('signed', {
				absoluteUrls: {
					allowHosts,
				},
			}),
		).toThrow("client 'signed' has absoluteUrls.allowHosts")
	})
})

describe('resolveClient — the streamIdleTimeout check', () => {
	it.each([
		0,
		-1,
		Number.NaN,
	])('fails streamIdleTimeout %s', (streamIdleTimeout) => {
		expect(() =>
			resolveClient('files', {
				baseUrl: 'https://files.test',
				streamIdleTimeout,
			}),
		).toThrow(
			`[HttpModule] client 'files' has streamIdleTimeout: ${streamIdleTimeout} — set a positive number of milliseconds`,
		)
	})

	it('normalises allowHosts to the spelling URL gives hosts', () => {
		expect(
			resolveClientOptions('signed', {
				absoluteUrls: {
					allowHosts: [
						'*.MÜNCHEN.test.',
						'Files.Test',
					],
				},
			}).absoluteUrls?.allowHosts,
		).toEqual([
			'*.xn--mnchen-3ya.test',
			'files.test',
		])
	})
})
