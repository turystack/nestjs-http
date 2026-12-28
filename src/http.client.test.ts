import { stripVTControlCharacters } from 'node:util'

import type { ArgumentsHost } from '@nestjs/common'
import { isLogged } from '@turystack/exceptions'
import { AppErrorTransform } from '@turystack/nestjs-server'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import {
	HttpCircuitOpenError,
	HttpInvalidRequestError,
	HttpInvalidResponseError,
	HttpStatusError,
	HttpTimeoutError,
	HttpUnreachableError,
} from '@/http.errors.js'
import type { HttpLogger } from '@/http.types.js'
import { createHttpTestingModule, type HttpTestingModule } from '@/testing.js'

const sleep = (milliseconds: number) =>
	new Promise((resolve) => setTimeout(resolve, milliseconds))

/** A logger that keeps every line, by level. */
function captureLogger() {
	const lines: {
		args: Record<string, unknown>
		level: 'error' | 'info' | 'warn'
		message: string
	}[] = []
	const logger: HttpLogger = {
		error: (message, args) =>
			lines.push({
				args: args as Record<string, unknown>,
				level: 'error',
				message,
			}),
		info: (message, args) =>
			lines.push({
				args: args as Record<string, unknown>,
				level: 'info',
				message,
			}),
		warn: (message, args) =>
			lines.push({
				args: args as Record<string, unknown>,
				level: 'warn',
				message,
			}),
	}

	return {
		lines,
		logger,
	}
}

/** Header values the mock saw, one entry per request. */
function headerLog(name: string) {
	const seen: (string | undefined)[] = []

	return {
		reply: (options: { headers?: unknown }) => {
			const headers = options.headers as Record<string, string>
			seen.push(headers[name])

			return {}
		},
		seen,
	}
}

let http: HttpTestingModule | undefined

afterEach(async () => {
	await http?.close()
	http = undefined
})

describe('precedence: defaults → client → call', () => {
	it('lets the more specific level win for headers', async () => {
		http = createHttpTestingModule(
			{
				partner: {
					baseUrl: 'https://partner.test/v1',
					headers: {
						'X-Level': 'client',
						'X-Only-Client': 'yes',
					},
				},
			},
			{
				defaults: {
					headers: {
						'x-level': 'defaults',
						'x-only-defaults': 'yes',
					},
				},
			},
		)
		let seen: Record<string, string> = {}

		http
			.mock('partner')
			.get('/echo')
			.reply(200, (options) => {
				seen = options.headers as Record<string, string>

				return {}
			})

		await http.client('partner').get('/echo', {
			headers: {
				'X-LEVEL': 'call',
			},
		})

		expect(seen).toMatchObject({
			'x-level': 'call',
			'x-only-client': 'yes',
			'x-only-defaults': 'yes',
		})
	})

	it('lets the client override the defaults retry, and the call the client', async () => {
		http = createHttpTestingModule(
			{
				partner: {
					baseUrl: 'https://partner.test',
					retry: {
						attempts: 2,
					},
				},
			},
			{
				defaults: {
					retry: {
						attempts: 5,
					},
				},
			},
		)
		const pool = http.mock('partner')
		const attempts = vi.fn()

		pool
			.get('/flaky')
			.reply(503, () => {
				attempts()

				return ''
			})
			.times(5)

		await expect(http.client('partner').get('/flaky')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		expect(attempts).toHaveBeenCalledTimes(2)

		attempts.mockClear()
		await expect(
			http.client('partner').get('/flaky', {
				retry: {
					attempts: 1,
				},
			}),
		).rejects.toBeInstanceOf(HttpStatusError)
		expect(attempts).toHaveBeenCalledTimes(1)
	})

	it('lets the call override the client timeout', async () => {
		http = createHttpTestingModule(
			{
				slow: {
					baseUrl: 'https://slow.test',
					retry: false,
					timeout: 5_000,
				},
			},
			{
				defaults: {
					timeout: 10_000,
				},
			},
		)
		http.mock('slow').get('/wait').reply(200, 'late').delay(200)

		await expect(
			http.client('slow').get('/wait', {
				timeout: 20,
			}),
		).rejects.toMatchObject({
			timeoutMilliseconds: 20,
		})
	})
})

describe('retry', () => {
	it('retries a GET that failed with 5xx and reports the attempts', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				viacep: {
					baseUrl: 'https://viacep.com.br/ws',
				},
			},
			{
				logger,
			},
		)
		const pool = http.mock('viacep')

		pool.get('/01310100/json').reply(503, '')
		pool.get('/01310100/json').reply(200, {
			cep: '01310-100',
		})

		const response = await http.client('viacep').get('/01310100/json')

		expect(response.status).toBe(200)
		expect(response.data).toEqual({
			cep: '01310-100',
		})
		expect(lines).toHaveLength(1)
		expect(lines[0]?.args).toMatchObject({
			attempt: 2,
			status: 200,
		})
	})

	it('does not retry a 4xx', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		const pool = http.mock('viacep')

		pool.get('/bad/json').reply(400, '')
		pool.get('/bad/json').reply(200, {})

		await expect(http.client('viacep').get('/bad/json')).rejects.toMatchObject({
			client: 'viacep',
			metadata: undefined,
			status: 400,
		})
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('does not retry a POST under the default methods', async () => {
		http = createHttpTestingModule({
			partner: {
				baseUrl: 'https://partner.test',
			},
		})
		const pool = http.mock('partner')

		pool.post('/orders').reply(503, '')
		pool.post('/orders').reply(201, {})

		await expect(
			http.client('partner').post('/orders', {
				body: {
					sku: 'a',
				},
			}),
		).rejects.toBeInstanceOf(HttpStatusError)
		// The second interceptor is still waiting: one attempt only.
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('does not retry a POST with idempotency but neither auto nor a key', async () => {
		http = createHttpTestingModule({
			stripe: {
				baseUrl: 'https://api.stripe.test',
				idempotency: {
					header: 'Idempotency-Key',
				},
				retry: {
					methods: [
						'GET',
						'POST',
					],
				},
			},
		})
		const pool = http.mock('stripe')

		pool.post('/refunds').reply(503, '')
		pool.post('/refunds').reply(200, {})

		await expect(http.client('stripe').post('/refunds')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('disables retry for one call with retry: false', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		const pool = http.mock('viacep')

		pool.get('/x').reply(503, '')
		pool.get('/x').reply(200, {})

		await expect(
			http.client('viacep').get('/x', {
				retry: false,
			}),
		).rejects.toBeInstanceOf(HttpStatusError)
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})
})

describe('idempotency', () => {
	const stripe = {
		baseUrl: 'https://api.stripe.test/v1',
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
	} as const

	it('sends one auto key per call, the same on every attempt', async () => {
		http = createHttpTestingModule({
			stripe: {
				...stripe,
				retry: {
					methods: [
						...stripe.retry.methods,
					],
				},
			},
		})
		const pool = http.mock('stripe')
		const keys = headerLog('idempotency-key')

		pool.post('/payment_intents').reply(503, keys.reply).times(2)
		pool.post('/payment_intents').reply(200, keys.reply)

		await http.client('stripe').post('/payment_intents', {
			body: {
				amount: 100,
			},
		})

		expect(keys.seen).toHaveLength(3)
		expect(keys.seen[0]).toMatch(/^[0-9a-f-]{36}$/)
		expect(new Set(keys.seen).size).toBe(1)

		pool.post('/payment_intents').reply(200, keys.reply)
		await http.client('stripe').post('/payment_intents')

		// A new call is a new operation: a new key.
		expect(keys.seen[3]).not.toBe(keys.seen[0])
	})

	it('uses the call key over the auto one, on every attempt', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				stripe: {
					...stripe,
					retry: {
						methods: [
							...stripe.retry.methods,
						],
					},
				},
			},
			{
				logger,
			},
		)
		const pool = http.mock('stripe')
		const keys = headerLog('idempotency-key')

		pool.post('/payment_intents').reply(503, keys.reply)
		pool.post('/payment_intents').reply(200, keys.reply)

		await http.client('stripe').post('/payment_intents', {
			idempotencyKey: 'pay_123',
		})

		expect(keys.seen).toEqual([
			'pay_123',
			'pay_123',
		])
		// Not a credential: the line names the key the provider deduplicated on.
		expect(lines.at(-1)).toMatchObject({
			args: {
				idempotency_key: 'pay_123',
				status: 200,
			},
			message: 'http request',
		})
	})

	it('logs the auto key it generated', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				stripe: {
					...stripe,
					retry: {
						methods: [
							...stripe.retry.methods,
						],
					},
				},
			},
			{
				logger,
			},
		)
		const pool = http.mock('stripe')
		const keys = headerLog('idempotency-key')

		pool.post('/payment_intents').reply(200, keys.reply)
		await http.client('stripe').post('/payment_intents')

		expect(lines.at(-1)).toMatchObject({
			args: {
				idempotency_key: keys.seen[0],
			},
			message: 'http request',
		})
	})

	it('refuses a call key on a client without idempotency, coded and logged once', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				partner: {
					baseUrl: 'https://partner.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('partner').post('/orders').reply(200, '')

		const error = await http
			.client('partner')
			.post('/orders', {
				idempotencyKey: 'k',
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpInvalidRequestError)
		expect(error).toMatchObject({
			cause: 'idempotency_header_missing',
			client: 'partner',
			code: 'http.invalid_request',
			message: 'The request to the external service could not be sent.',
			metadata: undefined,
			statusCode: 500,
		})
		expect(lines).toEqual([
			{
				args: {
					attempt: 0,
					cause: 'idempotency_header_missing',
					client: 'partner',
					duration_milliseconds: expect.any(Number),
					error: 'http.invalid_request',
					idempotency_key: 'k',
					method: 'POST',
					path: '/orders',
				},
				level: 'error',
				message: 'http request',
			},
		])
		// Never sent: the interceptor is still waiting.
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('retries a POST without a key when the client is unsafe: true', async () => {
		http = createHttpTestingModule({
			partner: {
				baseUrl: 'https://partner.test',
				retry: {
					methods: [
						'GET',
						'POST',
					],
					unsafe: true,
				},
			},
		})
		const pool = http.mock('partner')
		const keys = headerLog('idempotency-key')

		pool.post('/orders').reply(503, keys.reply)
		pool.post('/orders').reply(201, keys.reply)

		const response = await http.client('partner').post('/orders')

		expect(response.status).toBe(201)
		expect(keys.seen).toEqual([
			undefined,
			undefined,
		])
	})
})

describe('timeout', () => {
	it('maps an attempt over budget to http.timeout (504)', async () => {
		http = createHttpTestingModule({
			slow: {
				baseUrl: 'https://slow.test',
				retry: false,
				timeout: 20,
			},
		})
		http.mock('slow').get('/wait').reply(200, 'late').delay(200)

		const error = await http
			.client('slow')
			.get('/wait')
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpTimeoutError)
		expect(error).toMatchObject({
			code: 'http.timeout',
			message: 'The external service did not answer in time.',
			statusCode: 504,
		})
	})

	it('retries a timed-out GET', async () => {
		http = createHttpTestingModule({
			slow: {
				baseUrl: 'https://slow.test',
				timeout: 20,
			},
		})
		const pool = http.mock('slow')

		pool.get('/wait').reply(200, 'late').delay(200)
		pool.get('/wait').reply(200, 'on time')

		const response = await http.client('slow').get('/wait')

		expect(response.data).toBe('on time')
	})
})

describe('circuit breaker', () => {
	it('opens per client and leaves the other client alone', async () => {
		http = createHttpTestingModule({
			down: {
				baseUrl: 'https://down.test',
				circuitBreaker: {
					failureThreshold: 2,
					resetTimeout: 60_000,
				},
				retry: false,
			},
			up: {
				baseUrl: 'https://up.test',
				circuitBreaker: {
					failureThreshold: 2,
				},
				retry: false,
			},
		})
		http.mock('down').get('/x').reply(500, '').times(2)
		http.mock('up').get('/x').reply(200, 'fine')

		await expect(http.client('down').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		await expect(http.client('down').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		const open = await http
			.client('down')
			.get('/x')
			.catch((caught: unknown) => caught)

		expect(open).toBeInstanceOf(HttpCircuitOpenError)
		expect(open).toMatchObject({
			code: 'http.circuit_open',
			message: 'The external service is temporarily unavailable.',
			statusCode: 503,
		})
		// The API body gets no metadata; the client and the wait stay on plain fields.
		expect((open as HttpCircuitOpenError).metadata).toBeUndefined()
		expect((open as HttpCircuitOpenError).client).toBe('down')
		expect((open as HttpCircuitOpenError).retryAfterMilliseconds).toEqual(
			expect.any(Number),
		)

		// The isolation itself: the other client still reaches its provider.
		await expect(http.client('up').get('/x')).resolves.toMatchObject({
			data: 'fine',
		})
		expect(http.client('down').circuitState()).toBe('open')
		expect(http.client('up').circuitState()).toBe('closed')
	})

	it('half-opens after the reset timeout and closes on a good trial', async () => {
		http = createHttpTestingModule({
			flaky: {
				baseUrl: 'https://flaky.test',
				circuitBreaker: {
					failureThreshold: 1,
					resetTimeout: 30,
				},
				retry: false,
			},
		})
		const pool = http.mock('flaky')

		pool.get('/x').reply(500, '')
		pool.get('/x').reply(200, 'back')

		await expect(http.client('flaky').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		await expect(http.client('flaky').get('/x')).rejects.toBeInstanceOf(
			HttpCircuitOpenError,
		)

		await sleep(40)

		await expect(http.client('flaky').get('/x')).resolves.toMatchObject({
			data: 'back',
		})
		expect(http.client('flaky').circuitState()).toBe('closed')
	})

	it('does not count a 4xx toward opening', async () => {
		http = createHttpTestingModule({
			strict: {
				baseUrl: 'https://strict.test',
				circuitBreaker: {
					failureThreshold: 1,
				},
				retry: false,
			},
		})
		http.mock('strict').get('/x').reply(404, '')

		await expect(http.client('strict').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		expect(http.client('strict').circuitState()).toBe('closed')
	})

	it('can be disabled', async () => {
		http = createHttpTestingModule({
			raw: {
				baseUrl: 'https://raw.test',
				circuitBreaker: false,
				retry: false,
			},
		})
		http.mock('raw').get('/x').reply(500, '')

		await expect(http.client('raw').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		expect(http.client('raw').circuitState()).toBeUndefined()
	})
})

describe('response', () => {
	const address = z.object({
		cep: z.string(),
		logradouro: z.string(),
	})

	it('types and returns data validated by the schema', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http
			.mock('viacep')
			.get('/01310100/json')
			.reply(
				200,
				{
					cep: '01310-100',
					logradouro: 'Avenida Paulista',
				},
				{
					headers: {
						'content-type': 'application/json; charset=utf-8',
					},
				},
			)

		const response = await http.client('viacep').get('/01310100/json', {
			schema: address,
		})

		expectTypeOf(response.data).toEqualTypeOf<{
			cep: string
			logradouro: string
		}>()
		expect(response.data.logradouro).toBe('Avenida Paulista')
	})

	it('fails with http.invalid_response when the body breaks the schema', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http
			.mock('viacep')
			.get('/00000000/json')
			.reply(
				200,
				{
					erro: true,
				},
				{
					headers: {
						'content-type': 'application/json',
					},
				},
			)

		const error = await http
			.client('viacep')
			.get('/00000000/json', {
				schema: address,
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpInvalidResponseError)
		expect(error).toMatchObject({
			client: 'viacep',
			code: 'http.invalid_response',
			message: 'The external service sent an unexpected response.',
			metadata: undefined,
			statusCode: 502,
		})
	})

	it('fails with http.invalid_response on malformed JSON', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http
			.mock('viacep')
			.get('/x')
			.reply(200, '{not json', {
				headers: {
					'content-type': 'application/json',
				},
			})

		await expect(http.client('viacep').get('/x')).rejects.toBeInstanceOf(
			HttpInvalidResponseError,
		)
	})

	it('returns text bodies as text and empty bodies as undefined', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
			},
		})
		const pool = http.mock('api')

		pool.get('/text').reply(200, 'plain', {
			headers: {
				'content-type': 'text/plain',
			},
		})
		pool.delete('/item').reply(204, '')
		pool.head('/item').reply(200, '')

		await expect(http.client('api').get('/text')).resolves.toMatchObject({
			data: 'plain',
		})
		await expect(http.client('api').delete('/item')).resolves.toMatchObject({
			data: undefined,
			status: 204,
		})
		await expect(http.client('api').head('/item')).resolves.toMatchObject({
			data: undefined,
		})
	})

	it('sends an object body as JSON and appends the query', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test/',
			},
		})
		const pool = http.mock('api')
		let contentType: string | undefined

		pool
			.post(
				'/items?page=2&active=true',
				JSON.stringify({
					name: 'a',
				}),
			)
			.reply(201, (options) => {
				contentType = (options.headers as Record<string, string>)[
					'content-type'
				]

				return ''
			})
		pool.put('/items/1', 'raw text').reply(200, '')
		pool.patch('items/1?x=1&y=2').reply(200, '')

		await http.client('api').post('/items', {
			body: {
				name: 'a',
			},
			query: {
				active: true,
				page: 2,
				skip: undefined,
			},
		})
		await http.client('api').put('/items/1', {
			body: 'raw text',
		})
		await http.client('api').patch('items/1?x=1', {
			query: {
				y: 2,
			},
		})

		expect(contentType).toBe('application/json')
		expect(http.agent.pendingInterceptors()).toHaveLength(0)
	})

	it('maps a transport failure to http.unreachable', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				gone: {
					baseUrl: 'https://gone.test',
					retry: false,
				},
			},
			{
				logger,
			},
		)
		http
			.mock('gone')
			.get('/x')
			.replyWithError(
				Object.assign(new Error('connect ECONNREFUSED'), {
					code: 'ECONNREFUSED',
				}),
			)

		const error = await http
			.client('gone')
			.get('/x')
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpUnreachableError)
		expect(error).toMatchObject({
			code: 'http.unreachable',
			message: 'The external service could not be reached.',
			statusCode: 502,
		})
		expect(lines[0]).toMatchObject({
			args: {
				cause: 'ECONNREFUSED',
				error: 'http.unreachable',
			},
			level: 'error',
		})
	})

	it('passes a caller abort through without retrying', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/x').reply(200, 'late').delay(200)

		const controller = new AbortController()
		const call = http.client('api').get('/x', {
			signal: controller.signal,
		})

		controller.abort()

		await expect(call).rejects.toMatchObject({
			name: 'AbortError',
		})
		expect(lines[0]).toMatchObject({
			args: {
				attempt: 1,
				error: 'aborted',
			},
			level: 'warn',
		})
	})
})

describe('caller mistakes', () => {
	it('maps an invalid header value to http.invalid_request: no secret, unretried, off the circuit', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
					circuitBreaker: {
						failureThreshold: 1,
					},
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/x').reply(200, {})

		const error = await http
			.client('api')
			.get('/x', {
				headers: {
					authorization: 'Bearer sk_live_SE\nCRET',
				},
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpInvalidRequestError)
		expect(error).toMatchObject({
			client: 'api',
			code: 'http.invalid_request',
			message: 'The request to the external service could not be sent.',
			metadata: undefined,
			statusCode: 500,
		})
		expect((error as Error).cause).toBeUndefined()
		expect(String((error as Error).stack)).not.toContain('sk_live')
		expect(lines).toHaveLength(1)
		expect(lines[0]).toMatchObject({
			args: {
				attempt: 1,
				error: 'http.invalid_request',
			},
			level: 'error',
		})
		expect(JSON.stringify(lines)).not.toContain('sk_live')
		expect(http.client('api').circuitState()).toBe('closed')
		// Never sent: the interceptor is still waiting.
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('refuses a stream body, coded and logged once', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('api').put('/x').reply(200, '')

		const error = await http
			.client('api')
			.put('/x', {
				body: new ReadableStream(),
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpInvalidRequestError)
		expect(error).toMatchObject({
			cause: 'stream_body',
			code: 'http.invalid_request',
			message: 'The request to the external service could not be sent.',
		})
		expect(lines).toHaveLength(1)
		expect(lines[0]).toMatchObject({
			args: {
				attempt: 0,
				cause: 'stream_body',
				error: 'http.invalid_request',
			},
			level: 'error',
		})
		expect(http.client('api').circuitState()).toBe('closed')
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('leaves a half-open circuit half-open when the caller aborts the trial', async () => {
		http = createHttpTestingModule({
			flaky: {
				baseUrl: 'https://flaky.test',
				circuitBreaker: {
					failureThreshold: 1,
					resetTimeout: 20,
				},
				retry: false,
			},
		})
		const pool = http.mock('flaky')

		pool.get('/x').reply(500, '')
		pool.get('/x').reply(200, 'late').delay(200)

		await expect(http.client('flaky').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		await sleep(30)

		const controller = new AbortController()
		const trial = http.client('flaky').get('/x', {
			signal: controller.signal,
		})

		controller.abort()
		await expect(trial).rejects.toMatchObject({
			name: 'AbortError',
		})
		expect(http.client('flaky').circuitState()).toBe('half-open')
	})
})

describe('log line', () => {
	it('logs one line per call with the documented fields and no header at all', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				stripe: {
					baseUrl: 'https://api.stripe.test/v1',
					headers: {
						Authorization: 'Bearer sk_live_secret',
						Cookie: 'session=abc',
						'X-Trace': 'kept',
					},
				},
			},
			{
				logger,
			},
		)
		http.mock('stripe').get('/balance?api_key=leak').reply(200, {})

		await http.client('stripe').get('/balance?api_key=leak')

		expect(lines).toHaveLength(1)
		const [line] = lines

		expect(line?.level).toBe('info')
		expect(line?.message).toBe('http request')
		expect(line?.args).toEqual({
			attempt: 1,
			client: 'stripe',
			duration_milliseconds: expect.any(Number),
			method: 'GET',
			path: '/balance',
			status: 200,
		})
		expect(JSON.stringify(lines)).not.toContain('sk_live_secret')
		expect(JSON.stringify(lines)).not.toContain('session=abc')
		expect(JSON.stringify(lines)).not.toContain('leak')
	})

	it('keeps credentials under any header name out of the log', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/me').reply(200, {})

		await http.client('api').get('/me', {
			headers: {
				AUTHORIZATION: 'Basic dXNlcjpwYXNz',
				'X-Api-Key': 'K3Y_SECRET',
				'X-Auth-Token': 'T2_SECRET',
			},
		})

		expect(lines).toHaveLength(1)
		expect(lines[0]?.args).not.toHaveProperty('headers')
		expect(JSON.stringify(lines)).not.toMatch(
			/K3Y_SECRET|T2_SECRET|dXNlcjpwYXNz/,
		)
	})

	it('keeps the response body out of the error and the log', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
					retry: false,
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/x').reply(500, {
			card: '4242424242424242',
		})

		const error = await http
			.client('api')
			.get('/x')
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpStatusError)
		expect((error as HttpStatusError).metadata).toBeUndefined()
		expect((error as HttpStatusError).client).toBe('api')
		expect((error as HttpStatusError).status).toBe(500)
		expect(JSON.stringify(error)).not.toContain('4242')
		expect(JSON.stringify(lines)).not.toContain('4242')
		expect(lines[0]).toMatchObject({
			args: {
				error: 'http.status',
				status: 500,
			},
			level: 'error',
		})
	})

	it('logs a 4xx as a warning', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/x').reply(404, '')

		await expect(http.client('api').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		expect(lines[0]?.level).toBe('warn')
	})
})

describe('secrets in errors', () => {
	it('keeps only the transport code as the unreachable cause', async () => {
		http = createHttpTestingModule({
			gone: {
				baseUrl: 'https://gone.test',
				retry: false,
			},
		})
		http
			.mock('gone')
			.get('/u?k=SECRET_Q')
			.replyWithError(
				Object.assign(
					new Error('connect ECONNREFUSED https://gone.test/u?k=SECRET_Q'),
					{
						code: 'ECONNREFUSED',
					},
				),
			)

		const error = await http
			.client('gone')
			.get('/u?k=SECRET_Q')
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpUnreachableError)
		expect((error as Error).cause).toBe('ECONNREFUSED')
		expect(JSON.stringify(error)).not.toContain('SECRET_Q')
		expect(String((error as Error).stack)).not.toContain('SECRET_Q')
	})

	it('quotes nothing undici said about an invalid header value', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
			},
		})

		for (const value of [
			'Bearer SEC\nRET',
			'Bearer SEC\u0000RET',
		]) {
			const error = await http
				.client('api')
				.get('/x', {
					headers: {
						'x-api-key': value,
					},
				})
				.catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(HttpInvalidRequestError)
			expect((error as HttpInvalidRequestError).code).toBe(
				'http.invalid_request',
			)
			expect(JSON.stringify(error)).not.toContain('SEC')
		}
	})
})

describe('Retry-After', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it('waits the seconds a 429 asks for before the next attempt', async () => {
		vi.useFakeTimers({
			toFake: [
				'setTimeout',
				'clearTimeout',
				'Date',
			],
		})
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
				retry: {
					attempts: 2,
				},
			},
		})
		const pool = http.mock('api')
		let sent = 0

		pool.get('/r').reply(() => {
			sent += 1

			return {
				data: '',
				responseOptions: {
					headers: {
						'retry-after': '2',
					},
				},
				statusCode: 429,
			}
		})
		pool.get('/r').reply(() => {
			sent += 1

			return {
				data: 'ok',
				statusCode: 200,
			}
		})

		const call = http.client('api').get('/r')

		await vi.advanceTimersByTimeAsync(1_999)
		expect(sent).toBe(1)

		await vi.advanceTimersByTimeAsync(1)
		await expect(call).resolves.toMatchObject({
			data: 'ok',
		})
		expect(sent).toBe(2)
	})

	it('reads an HTTP-date on a 503', async () => {
		vi.useFakeTimers({
			now: new Date('2026-10-23T12:00:00Z'),
			toFake: [
				'setTimeout',
				'clearTimeout',
				'Date',
			],
		})
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
				retry: {
					attempts: 2,
				},
			},
		})
		const pool = http.mock('api')
		let sent = 0

		pool.get('/r').reply(() => {
			sent += 1

			return {
				data: '',
				responseOptions: {
					headers: {
						'retry-after': 'Fri, 23 Oct 2026 12:00:03 GMT',
					},
				},
				statusCode: 503,
			}
		})
		pool.get('/r').reply(() => {
			sent += 1

			return {
				data: 'ok',
				statusCode: 200,
			}
		})

		const call = http.client('api').get('/r')

		await vi.advanceTimersByTimeAsync(2_900)
		expect(sent).toBe(1)

		await vi.advanceTimersByTimeAsync(200)
		await expect(call).resolves.toMatchObject({
			data: 'ok',
		})
		expect(sent).toBe(2)
	})

	it('surfaces the 429 at once when the wait is over maxDelay', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
				retry: {
					attempts: 3,
					maxDelay: 1_000,
				},
			},
		})
		const pool = http.mock('api')

		pool.get('/r').reply(429, '', {
			headers: {
				'retry-after': '120',
			},
		})
		pool.get('/r').reply(200, 'ok')

		const error = await http
			.client('api')
			.get('/r')
			.catch((caught: unknown) => caught)

		expect(error).toMatchObject({
			retryAfterMilliseconds: 120_000,
			status: 429,
		})
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('puts the asked wait in the log line, never in the API body', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
					retry: {
						attempts: 2,
						maxDelay: 1_000,
					},
				},
			},
			{
				logger,
			},
		)
		http
			.mock('api')
			.get('/r')
			.reply(429, '', {
				headers: {
					'retry-after': '120',
				},
			})

		const error = await http
			.client('api')
			.get('/r')
			.catch((caught: unknown) => caught)

		expect((error as HttpStatusError).metadata).toBeUndefined()
		expect((error as HttpStatusError).client).toBe('api')
		expect(lines).toHaveLength(1)
		expect(lines[0]?.args).toMatchObject({
			error: 'http.status',
			retry_after_milliseconds: 120_000,
			status: 429,
		})
	})

	it('does not retry at once on a huge Retry-After under maxDelay: Infinity', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
				retry: {
					attempts: 2,
					maxDelay: Number.POSITIVE_INFINITY,
				},
			},
		})
		const pool = http.mock('api')

		pool.get('/r').reply(429, '', {
			headers: {
				'retry-after': '99999999999',
			},
		})
		pool.get('/r').reply(200, 'ok')

		const controller = new AbortController()
		const call = http
			.client('api')
			.get('/r', {
				signal: controller.signal,
			})
			.catch((caught: unknown) => caught)

		// An overflowed timer fires after 1 milliseconds and would have sent the retry.
		await sleep(50)
		expect(http.agent.pendingInterceptors()).toHaveLength(1)

		controller.abort(new Error('done waiting'))
		await expect(call).resolves.toMatchObject({
			message: 'done waiting',
		})
	})
})

describe('caller abort during the backoff', () => {
	it('stops waiting and rethrows the abort', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
				},
			},
			{
				defaults: {
					retry: {
						backoff: 'fixed',
						baseDelay: 10_000,
						jitter: false,
					},
				},
				logger,
			},
		)
		const pool = http.mock('api')

		pool.get('/x').reply(503, '')
		pool.get('/x').reply(200, 'late')

		const controller = new AbortController()
		const startedAt = Date.now()
		const call = http.client('api').get('/x', {
			signal: controller.signal,
		})

		setTimeout(() => controller.abort(), 30)

		await expect(call).rejects.toMatchObject({
			name: 'AbortError',
		})
		expect(Date.now() - startedAt).toBeLessThan(2_000)
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
		expect(lines[0]).toMatchObject({
			args: {
				attempt: 1,
				error: 'aborted',
			},
			level: 'warn',
		})
	})
})

describe('circuit per instance', () => {
	it('gives two clients with the same name two circuits', async () => {
		const first = createHttpTestingModule({
			stripe: {
				baseUrl: 'https://s1.test',
				circuitBreaker: {
					failureThreshold: 1,
				},
				retry: false,
			},
		})
		const second = createHttpTestingModule({
			stripe: {
				baseUrl: 'https://s2.test',
				retry: false,
			},
		})

		try {
			first.mock('stripe').get('/x').reply(500, '')
			second.mock('stripe').get('/x').reply(200, 'fine')

			await expect(first.client('stripe').get('/x')).rejects.toBeInstanceOf(
				HttpStatusError,
			)
			expect(first.client('stripe').circuitState()).toBe('open')

			await expect(second.client('stripe').get('/x')).resolves.toMatchObject({
				data: 'fine',
			})
			expect(second.client('stripe').circuitState()).toBe('closed')
		} finally {
			await first.close()
			await second.close()
		}
	})
})

describe('what reaches the API error body', () => {
	/**
	 * What the real `AppErrorTransform` of `@turystack/nestjs-server` answers,
	 * and what it wrote to the console while it did.
	 */
	const answer = (
		error: unknown,
	): {
		body: Record<string, unknown>
		log: string
	} => {
		const written: string[] = []
		const capture = (chunk: unknown) => {
			written.push(String(chunk))

			return true
		}
		const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(capture)
		const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(capture)
		const response = {
			headersSent: false,
			json: vi.fn(),
			status: vi.fn(),
		}
		response.status.mockReturnValue(response)

		try {
			new AppErrorTransform().catch(error, {
				switchToHttp: () => ({
					getResponse: () => response,
				}),
			} as unknown as ArgumentsHost)
		} finally {
			stdout.mockRestore()
			stderr.mockRestore()
		}

		return {
			body: response.json.mock.calls[0]?.[0] as Record<string, unknown>,
			log: stripVTControlCharacters(written.join('')),
		}
	}

	/** The body, once the `http request` line was the only line written. */
	const body = (error: unknown): Record<string, unknown> => {
		const { body: answered, log } = answer(error)

		// The client's `http request` line is the failure's record: the
		// transform does not write a second one.
		expect(isLogged(error)).toBe(true)
		expect(log).toBe('')

		return answered
	}

	it('flags a failure it logged, so the exception filter does not log it again', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
					retry: false,
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/x').reply(500, '')

		const error = await http
			.client('api')
			.get('/x')
			.catch((caught: unknown) => caught)

		expect(lines).toHaveLength(1)
		expect(lines[0]).toMatchObject({
			args: {
				client: 'api',
				error: 'http.status',
				status: 500,
			},
			level: 'error',
		})
		expect(isLogged(error)).toBe(true)
		expect(Object.keys(error as object)).not.toContain('logged')
		expect(answer(error).log).toBe('')
	})

	it('leaves an http error the client never logged to the exception filter', () => {
		const error = new HttpStatusError('api', 503)
		const { log } = answer(error)

		expect(isLogged(error)).toBe(false)
		expect(log).toContain('http.status')
		expect(log).toMatch(/client['"]?: ['"]api['"]/)
	})

	it('keeps the upstream status out of the body but in the log line', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
					retry: false,
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/x').reply(503, '')

		const error = await http
			.client('api')
			.get('/x')
			.catch((caught: unknown) => caught)

		expect(body(error)).toEqual({
			code: 'http.status',
			message: 'The external service answered with an error.',
			status_code: 502,
		})
		expect(body(error)).not.toHaveProperty('statusCode')
		expect(lines[0]?.args).toMatchObject({
			error: 'http.status',
			status: 503,
		})
	})

	it('keeps the timeout budget out of the body but in the log line', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				slow: {
					baseUrl: 'https://slow.test',
					retry: false,
					timeout: 20,
				},
			},
			{
				logger,
			},
		)
		http.mock('slow').get('/wait').reply(200, 'late').delay(200)

		const error = await http
			.client('slow')
			.get('/wait')
			.catch((caught: unknown) => caught)

		expect(body(error)).toEqual({
			code: 'http.timeout',
			message: 'The external service did not answer in time.',
			status_code: 504,
		})
		expect(lines[0]?.args).toMatchObject({
			error: 'http.timeout',
			timeout_milliseconds: 20,
		})
	})
})

describe('query', () => {
	it('drops null and undefined entries', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
			},
		})
		http.mock('api').get('/items?page=1').reply(200, '')

		await http.client('api').get('/items', {
			query: {
				gone: null,
				page: 1,
				skip: undefined,
			},
		})

		expect(http.agent.pendingInterceptors()).toHaveLength(0)
	})
})

describe('path in the log line', () => {
	async function logged(
		client: Record<string, unknown>,
		call: {
			path: string
			route?: string
		},
	) {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				hook: {
					baseUrl: 'https://hooks.test',
					...client,
				},
			},
			{
				logger,
			},
		)
		http
			.mock('hook')
			.post(call.path.split('#')[0] as string)
			.reply(200, '')

		await http.client('hook').post(call.path, {
			retry: false,
			...(call.route !== undefined && {
				route: call.route,
			}),
		})

		expect(lines).toHaveLength(1)

		return lines[0]?.args as Record<string, unknown>
	}

	it('logs the path without query or fragment by default', async () => {
		const line = await logged(
			{},
			{
				path: '/v1/items?api_key=leak#frag',
			},
		)

		expect(line.path).toBe('/v1/items')
	})

	it('drops a fragment that has no query before it', async () => {
		const line = await logged(
			{},
			{
				path: '/v1/items#sk_live_frag',
			},
		)

		expect(line.path).toBe('/v1/items')
	})

	it('leaves the path out with logPath: false — a Slack webhook', async () => {
		const line = await logged(
			{
				logPath: false,
			},
			{
				path: '/services/T000/B000/xoxsecret',
			},
		)

		expect(line).not.toHaveProperty('path')
		expect(JSON.stringify(line)).not.toContain('xoxsecret')
		expect(line).toMatchObject({
			method: 'POST',
			status: 200,
		})
	})

	it('logs what a logPath function returns — a Telegram bot token', async () => {
		const seen: string[] = []
		const line = await logged(
			{
				logPath: (path: string) => {
					seen.push(path)

					return path.replace(/^\/bot[^/]+/, '/bot***')
				},
			},
			{
				path: '/bot123:AAsecret/sendMessage?chat_id=9',
			},
		)

		expect(line.path).toBe('/bot***/sendMessage')
		// The function never sees the query string.
		expect(seen).toEqual([
			'/bot123:AAsecret/sendMessage',
		])
	})

	it('drops the path when the logPath function throws', async () => {
		const line = await logged(
			{
				logPath: () => {
					throw new Error('redaction broke')
				},
			},
			{
				path: '/bot123:AAsecret/sendMessage',
			},
		)

		expect(line).not.toHaveProperty('path')
	})

	it('logs the call route instead of the filled-in path', async () => {
		const line = await logged(
			{},
			{
				path: '/v1/customers/cus_SECRET',
				route: '/v1/customers/:id',
			},
		)

		expect(line.path).toBe('/v1/customers/:id')
		expect(JSON.stringify(line)).not.toContain('cus_SECRET')
	})

	it('lets the route win over logPath: false', async () => {
		const line = await logged(
			{
				logPath: false,
			},
			{
				path: '/services/T000/B000/xoxsecret',
				route: '/services/:team/:bot/:secret',
			},
		)

		expect(line.path).toBe('/services/:team/:bot/:secret')
	})
})

describe('caller signal', () => {
	it('links it with one listener per attempt, not AbortSignal.any', async () => {
		const any = vi.spyOn(AbortSignal, 'any')
		const controller = new AbortController()
		const added = vi.spyOn(controller.signal, 'addEventListener')
		const removed = vi.spyOn(controller.signal, 'removeEventListener')

		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
			},
		})
		http.mock('api').get('/x').reply(200, 'ok').times(3)

		for (let call = 0; call < 3; call += 1) {
			await http.client('api').get('/x', {
				signal: controller.signal,
			})
		}

		// AbortSignal.any keeps every composite reachable from a long-lived
		// source: the heap grew on every call.
		expect(any).not.toHaveBeenCalled()
		expect(added).toHaveBeenCalledTimes(3)
		expect(added).toHaveBeenCalledWith('abort', expect.any(Function), {
			once: true,
		})
		expect(removed).toHaveBeenCalledTimes(3)
		any.mockRestore()
	})

	it('still aborts the request in flight', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
			},
		})
		http.mock('api').get('/slow').reply(200, 'late').delay(500)

		const controller = new AbortController()
		const call = http.client('api').get('/slow', {
			signal: controller.signal,
			timeout: 5_000,
		})

		setTimeout(() => controller.abort(new Error('caller gave up')), 20)
		await expect(call).rejects.toThrow('caller gave up')
	})
})

describe('circuit transitions', () => {
	it('logs one line per transition, with the client and the new state', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				flaky: {
					baseUrl: 'https://flaky.test',
					circuitBreaker: {
						failureThreshold: 1,
						resetTimeout: 20,
					},
					retry: false,
				},
			},
			{
				logger,
			},
		)
		const pool = http.mock('flaky')

		pool.get('/x').reply(500, '')
		pool.get('/x').reply(200, 'back')

		await http
			.client('flaky')
			.get('/x')
			.catch(() => undefined)
		await http
			.client('flaky')
			.get('/x')
			.catch(() => undefined)
		await sleep(30)
		await http.client('flaky').get('/x')

		const circuit = lines.filter((line) => line.message === 'http circuit')

		expect(circuit).toEqual([
			{
				args: {
					client: 'flaky',
					from: 'closed',
					state: 'open',
				},
				level: 'warn',
				message: 'http circuit',
			},
			{
				args: {
					client: 'flaky',
					from: 'open',
					state: 'half-open',
				},
				level: 'info',
				message: 'http circuit',
			},
			{
				args: {
					client: 'flaky',
					from: 'half-open',
					state: 'closed',
				},
				level: 'info',
				message: 'http circuit',
			},
		])
		// Still exactly one line per call: three calls, three request lines.
		expect(
			lines.filter((line) => line.message === 'http request'),
		).toHaveLength(3)
		// The open circuit's refusal carries its wait in the log line.
		expect(
			lines.find((line) => line.args.error === 'http.circuit_open')?.args
				.retry_after_milliseconds,
		).toEqual(expect.any(Number))
	})
})

describe('accept', () => {
	const intentSchema = z.union([
		z.object({
			id: z.string(),
			status: z.literal('succeeded'),
		}),
		z.object({
			error: z.object({
				code: z.literal('card_declined'),
				decline_code: z.string(),
			}),
		}),
	])

	it('returns an accepted 402 as a response, body parsed and typed', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				stripe: {
					baseUrl: 'https://api.stripe.test/v1',
					retry: false,
				},
			},
			{
				logger,
			},
		)
		http
			.mock('stripe')
			.post('/payment_intents')
			.reply(402, {
				error: {
					code: 'card_declined',
					decline_code: 'insufficient_funds',
				},
			})

		const response = await http.client('stripe').post('/payment_intents', {
			accept: [
				402,
			],
			body: {
				amount: 1_000,
			},
			schema: intentSchema,
		})

		expectTypeOf(response.data).toEqualTypeOf<z.infer<typeof intentSchema>>()
		expect(response.status).toBe(402)
		expect(response.data).toEqual({
			error: {
				code: 'card_declined',
				decline_code: 'insufficient_funds',
			},
		})
		// The line records the status; the body stays out.
		expect(lines).toHaveLength(1)
		expect(lines[0]?.args).toMatchObject({
			path: '/payment_intents',
			status: 402,
		})
		expect(lines[0]?.args).not.toHaveProperty('error')
		expect(JSON.stringify(lines)).not.toContain('insufficient_funds')
	})

	it('throws http.status on a 402 the call does not accept', async () => {
		http = createHttpTestingModule({
			stripe: {
				baseUrl: 'https://api.stripe.test/v1',
				retry: false,
			},
		})
		http.mock('stripe').post('/payment_intents').reply(402, {})

		await expect(
			http.client('stripe').post('/payment_intents', {
				body: {},
			}),
		).rejects.toMatchObject({
			code: 'http.status',
			message: 'The external service answered with an error.',
			status: 402,
		})
	})

	it('does not retry an accepted 429', async () => {
		http = createHttpTestingModule({
			api: {
				baseUrl: 'https://api.test',
				circuitBreaker: {
					failureThreshold: 1,
				},
				retry: {
					attempts: 3,
				},
			},
		})
		const pool = http.mock('api')

		pool.get('/x').reply(429, 'slow down')
		pool.get('/x').reply(200, 'never asked for')

		const response = await http.client('api').get('/x', {
			accept: [
				429,
			],
		})

		expect(response).toMatchObject({
			data: 'slow down',
			status: 429,
		})
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
		expect(http.client('api').circuitState()).toBe('closed')
	})

	it('validates an accepted body with the schema', async () => {
		http = createHttpTestingModule({
			stripe: {
				baseUrl: 'https://api.stripe.test/v1',
				retry: false,
			},
		})
		http.mock('stripe').post('/payment_intents').reply(402, {
			unexpected: true,
		})

		await expect(
			http.client('stripe').post('/payment_intents', {
				accept: [
					402,
				],
				schema: intentSchema,
			}),
		).rejects.toBeInstanceOf(HttpInvalidResponseError)
	})

	it('takes the client accept, and a call accept replaces it', async () => {
		http = createHttpTestingModule({
			stripe: {
				accept: [
					402,
				],
				baseUrl: 'https://api.stripe.test/v1',
				retry: false,
			},
		})
		const pool = http.mock('stripe')

		pool.post('/a').reply(402, {})
		pool.post('/b').reply(402, {})

		await expect(http.client('stripe').post('/a')).resolves.toMatchObject({
			status: 402,
		})
		await expect(
			http.client('stripe').post('/b', {
				accept: [],
			}),
		).rejects.toBeInstanceOf(HttpStatusError)
	})

	it.each([
		301,
		503,
	])('refuses %s in a call accept, coded and logged once', async (status) => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				api: {
					baseUrl: 'https://api.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('api').get('/x').reply(200, '')

		const error = await http
			.client('api')
			.get('/x', {
				accept: [
					status,
				],
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpInvalidRequestError)
		expect(error).toMatchObject({
			cause: 'invalid_accept',
		})
		expect(lines).toHaveLength(1)
		expect(lines[0]?.args).toMatchObject({
			attempt: 0,
			cause: 'invalid_accept',
			error: 'http.invalid_request',
		})
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})
})
