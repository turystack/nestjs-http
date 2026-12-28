import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

import { isLogged } from '@turystack/exceptions'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HTTP_METRIC, HTTP_STREAM_METRIC, HttpClient } from '@/http.client.js'
import {
	HttpCircuitOpenError,
	HttpIdleTimeoutError,
	HttpRangeNotSatisfiableError,
	HttpStatusError,
	HttpTimeoutError,
	HttpUnreachableError,
} from '@/http.errors.js'
import { resolveClient } from '@/http.options.js'
import type { HttpClientOptions, HttpLogger } from '@/http.types.js'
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

/** Reads a body to the end, as text. */
async function readText(body: ReadableStream<Uint8Array>): Promise<string> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let text = ''

	for (;;) {
		const chunk = await reader.read()

		if (chunk.done) {
			return text
		}

		text += decoder.decode(chunk.value, {
			stream: true,
		})
	}
}

/**
 * A real server on 127.0.0.1: `MockAgent` answers a body in one piece, so a
 * body that stalls or breaks halfway needs a socket. Reached through a
 * `baseUrl` client, which the private-host guard does not apply to.
 */
async function serve(
	handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
	const server = createServer(handler)

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

	const { port } = server.address() as AddressInfo

	return {
		baseUrl: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections()
				server.close(() => resolve())
			}),
	}
}

function realClient(
	options: HttpClientOptions,
	logger: HttpLogger,
	metrics?: {
		duration: (
			name: string,
			milliseconds: number,
			dimensions?: Record<string, string>,
		) => void
	},
) {
	return new HttpClient(
		resolveClient('files', {
			retry: {
				attempts: 3,
				baseDelay: 0,
			},
			...options,
		}),
		{
			logger,
			metrics: () => metrics,
		},
	)
}

let http: HttpTestingModule | undefined
let server: Awaited<ReturnType<typeof serve>> | undefined

/** Starts a server for this test, closed after it; returns its base URL. */
async function start(
	handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
	server = await serve(handler)

	return server.baseUrl
}

afterEach(async () => {
	await http?.close()
	await server?.close()
	http = undefined
	server = undefined
})

describe('stream: success', () => {
	it('returns status, headers and an unread body on 200', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				files: {
					baseUrl: 'https://files.test',
				},
			},
			{
				logger,
			},
		)
		http
			.mock('files')
			.get('/report.csv')
			.reply(200, 'a,b\n1,2\n', {
				headers: {
					'content-length': '8',
				},
			})

		const response = await http.client('files').stream('/report.csv')

		expect(response.status).toBe(200)
		expect(response.headers.get('content-length')).toBe('8')
		expect(response.body).toBeInstanceOf(ReadableStream)
		// The headers line is written before the body is read.
		expect(lines.map((line) => line.message)).toEqual([
			'http request',
		])

		await expect(readText(response.body)).resolves.toBe('a,b\n1,2\n')
		expect(lines).toEqual([
			{
				args: expect.objectContaining({
					attempt: 1,
					client: 'files',
					method: 'GET',
					path: '/report.csv',
					status: 200,
				}),
				level: 'info',
				message: 'http request',
			},
			{
				args: {
					bytes: 8,
					client: 'files',
					duration_milliseconds: expect.any(Number),
					method: 'GET',
					path: '/report.csv',
					status: 200,
				},
				level: 'info',
				message: 'http stream',
			},
		])
	})

	it('resumes with Range and reads the 206', async () => {
		http = createHttpTestingModule({
			files: {
				baseUrl: 'https://files.test',
			},
		})
		let range: string | undefined

		http
			.mock('files')
			.get('/big.bin')
			.reply(
				206,
				(options) => {
					range = (options.headers as Record<string, string>).range

					return 'world'
				},
				{
					headers: {
						'content-range': 'bytes 6-10/11',
					},
				},
			)

		const response = await http.client('files').stream('/big.bin', {
			headers: {
				Range: 'bytes=6-',
			},
		})

		expect(range).toBe('bytes=6-')
		expect(response.status).toBe(206)
		expect(response.headers.get('content-range')).toBe('bytes 6-10/11')
		await expect(readText(response.body)).resolves.toBe('world')
	})

	it('emits HttpRequest at the headers and HttpStream at the end', async () => {
		const duration = vi.fn()

		const baseUrl = await start((_request, response) => {
			response.end('done')
		})

		const client = realClient(
			{
				baseUrl,
			},
			captureLogger().logger,
			{
				duration,
			},
		)
		const response = await client.stream('/x')

		await readText(response.body)

		expect(duration.mock.calls).toEqual([
			[
				HTTP_METRIC,
				expect.any(Number),
				{
					client: 'files',
					method: 'GET',
					status: '200',
				},
			],
			[
				HTTP_STREAM_METRIC,
				expect.any(Number),
				{
					client: 'files',
					outcome: 'complete',
				},
			],
		])
	})
})

describe('stream: 416', () => {
	it('fails with http.range_not_satisfiable, the size read, not retried', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				files: {
					baseUrl: 'https://files.test',
				},
			},
			{
				logger,
			},
		)
		const sent = vi.fn()

		http
			.mock('files')
			.get('/big.bin')
			.reply(
				416,
				() => {
					sent()

					return ''
				},
				{
					headers: {
						'content-range': 'bytes */11',
					},
				},
			)
			.times(3)

		const error = await http
			.client('files')
			.stream('/big.bin', {
				headers: {
					range: 'bytes=11-',
				},
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(HttpRangeNotSatisfiableError)
		expect(error).toMatchObject({
			client: 'files',
			code: 'http.range_not_satisfiable',
			size: 11,
			status: 416,
			statusCode: 502,
		})
		expect(isLogged(error)).toBe(true)
		expect(sent).toHaveBeenCalledTimes(1)
		expect(lines).toEqual([
			{
				args: expect.objectContaining({
					attempt: 1,
					error: 'http.range_not_satisfiable',
					status: 416,
				}),
				level: 'warn',
				message: 'http request',
			},
		])
	})
})

describe('416 on any verb', () => {
	it('fails a get on 416 with http.range_not_satisfiable too', async () => {
		http = createHttpTestingModule({
			files: {
				baseUrl: 'https://files.test',
			},
		})
		http
			.mock('files')
			.get('/big.bin')
			.reply(416, '', {
				headers: {
					'content-range': 'bytes */11',
				},
			})

		await expect(
			http.client('files').get('/big.bin', {
				headers: {
					range: 'bytes=20-',
				},
			}),
		).rejects.toMatchObject({
			code: 'http.range_not_satisfiable',
			size: 11,
		})
	})
})

describe('stream: bytes as stored', () => {
	it('asks for accept-encoding: identity unless the call sets one', async () => {
		http = createHttpTestingModule({
			files: {
				baseUrl: 'https://files.test',
			},
		})
		const seen: (string | undefined)[] = []
		const pool = http.mock('files')
		const record = (options: { headers?: unknown }) => {
			seen.push((options.headers as Record<string, string>)['accept-encoding'])

			return 'x'
		}

		pool.get('/a').reply(200, record)
		pool.get('/a').reply(200, record)

		await (await http.client('files').stream('/a')).body.cancel()
		await (
			await http.client('files').stream('/a', {
				headers: {
					'Accept-Encoding': 'gzip',
				},
			})
		).body.cancel()

		expect(seen).toEqual([
			'identity',
			'gzip',
		])
	})
})

describe('stream: retry and circuit until the headers', () => {
	it('retries a 503 before the headers', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				files: {
					baseUrl: 'https://files.test',
				},
			},
			{
				logger,
			},
		)
		const pool = http.mock('files')

		pool.get('/big.bin').reply(503, '')
		pool.get('/big.bin').reply(200, 'whole')

		const response = await http.client('files').stream('/big.bin')

		await expect(readText(response.body)).resolves.toBe('whole')
		expect(lines[0]?.args).toMatchObject({
			attempt: 2,
			status: 200,
		})
	})

	it('maps a slow first byte to http.timeout', async () => {
		http = createHttpTestingModule({
			files: {
				baseUrl: 'https://files.test',
				retry: false,
			},
		})
		http.mock('files').get('/slow').reply(200, 'late').delay(200)

		await expect(
			http.client('files').stream('/slow', {
				timeout: 20,
			}),
		).rejects.toBeInstanceOf(HttpTimeoutError)
	})

	it('never retries once the body is handed over', async () => {
		const { lines, logger } = captureLogger()
		let requests = 0

		const baseUrl = await start((_request, response) => {
			requests += 1
			response.writeHead(200, {
				'content-length': '100',
			})
			response.write('partial')
			// The connection breaks before the promised 100 bytes.
			setTimeout(() => response.socket?.destroy(), 20)
		})

		const client = realClient(
			{
				baseUrl,
			},
			logger,
		)
		const response = await client.stream('/big.bin')
		const error = await readText(response.body).catch(
			(caught: unknown) => caught,
		)

		expect(error).toBeInstanceOf(HttpUnreachableError)
		expect(isLogged(error)).toBe(true)
		expect(requests).toBe(1)
		expect(lines.at(-1)).toEqual({
			args: expect.objectContaining({
				bytes: 7,
				error: 'http.unreachable',
				status: 200,
			}),
			level: 'error',
			message: 'http stream',
		})
	})

	it('opens the circuit on 5xx before the headers and refuses the next stream', async () => {
		http = createHttpTestingModule({
			files: {
				baseUrl: 'https://files.test',
				circuitBreaker: {
					failureThreshold: 1,
					resetTimeout: 60_000,
				},
				retry: false,
			},
		})
		http.mock('files').get('/big.bin').reply(500, '')

		await expect(
			http.client('files').stream('/big.bin'),
		).rejects.toBeInstanceOf(HttpStatusError)
		await expect(
			http.client('files').stream('/big.bin'),
		).rejects.toBeInstanceOf(HttpCircuitOpenError)
		expect(http.client('files').circuitState()).toBe('open')
	})

	it('leaves the circuit closed when the body fails after the headers', async () => {
		const baseUrl = await start((_request, response) => {
			response.writeHead(200)
			response.write('x')
		})

		const client = realClient(
			{
				baseUrl,
				circuitBreaker: {
					failureThreshold: 1,
				},
			},
			captureLogger().logger,
		)
		const response = await client.stream('/stall', {
			idleTimeout: 30,
		})

		await expect(readText(response.body)).rejects.toBeInstanceOf(
			HttpIdleTimeoutError,
		)
		expect(client.circuitState()).toBe('closed')
	})
})

describe('stream: idle timeout', () => {
	it('aborts a body gone silent with http.idle_timeout and closes the socket', async () => {
		const { lines, logger } = captureLogger()
		let closed = false

		const baseUrl = await start((request, response) => {
			response.writeHead(200)
			response.write('first')
			request.socket.on('close', () => {
				closed = true
			})
		})

		const client = realClient(
			{
				baseUrl,
			},
			logger,
		)
		const response = await client.stream('/stall', {
			idleTimeout: 50,
		})
		const error = await readText(response.body).catch(
			(caught: unknown) => caught,
		)

		expect(error).toBeInstanceOf(HttpIdleTimeoutError)
		expect(error).toMatchObject({
			code: 'http.idle_timeout',
			idleTimeoutMilliseconds: 50,
			statusCode: 504,
		})
		expect(isLogged(error)).toBe(true)
		expect(lines.at(-1)).toEqual({
			args: expect.objectContaining({
				bytes: 5,
				error: 'http.idle_timeout',
				idle_timeout_milliseconds: 50,
			}),
			level: 'error',
			message: 'http stream',
		})

		await sleep(50)
		expect(closed).toBe(true)
	})

	it('takes the client streamIdleTimeout when the call sets none', async () => {
		const baseUrl = await start((_request, response) => {
			response.writeHead(200)
			response.write('x')
		})

		const client = realClient(
			{
				baseUrl,
				streamIdleTimeout: 40,
			},
			captureLogger().logger,
		)
		const response = await client.stream('/stall')

		await expect(readText(response.body)).rejects.toMatchObject({
			idleTimeoutMilliseconds: 40,
		})
	})

	it('does not count the time the reader spends between reads', async () => {
		const baseUrl = await start((_request, response) => {
			response.end('all at once')
		})

		const client = realClient(
			{
				baseUrl,
			},
			captureLogger().logger,
		)
		const response = await client.stream('/fast', {
			idleTimeout: 20,
		})
		const reader = response.body.getReader()

		// A slow reader — an upload of the previous part — is not a silent provider.
		await sleep(80)
		const first = await reader.read()

		expect(first.done).toBe(false)
		await sleep(80)
		await expect(reader.read()).resolves.toMatchObject({
			done: true,
		})
	})
})

describe('stream: no budget for the whole body', () => {
	it('reads a body for longer than the attempt timeout', async () => {
		const baseUrl = await start((_request, response) => {
			response.writeHead(200)
			let sent = 0
			const tick = setInterval(() => {
				sent += 1
				response.write('.')

				if (sent === 6) {
					clearInterval(tick)
					response.end()
				}
			}, 25)
		})

		const client = realClient(
			{
				baseUrl,
				timeout: 50,
			},
			captureLogger().logger,
		)
		const response = await client.stream('/slow-body', {
			idleTimeout: 1_000,
		})

		await expect(readText(response.body)).resolves.toBe('......')
	})

	it('refuses an idleTimeout that is not positive', async () => {
		http = createHttpTestingModule({
			files: {
				baseUrl: 'https://files.test',
			},
		})

		await expect(
			http.client('files').stream('/x', {
				idleTimeout: 0,
			}),
		).rejects.toMatchObject({
			cause: 'invalid_idle_timeout',
			code: 'http.invalid_request',
		})
	})
})

describe('stream: ending early', () => {
	it('ends a body-less 204 at once, line written', async () => {
		const { lines, logger } = captureLogger()

		http = createHttpTestingModule(
			{
				files: {
					baseUrl: 'https://files.test',
				},
			},
			{
				logger,
			},
		)
		http.mock('files').get('/empty').reply(204, '')

		const response = await http.client('files').stream('/empty')

		expect(response.status).toBe(204)
		expect(lines.map((line) => line.message)).toEqual([
			'http request',
			'http stream',
		])
		await expect(readText(response.body)).resolves.toBe('')
	})

	it('logs an abort through pipeTo as aborted, not cancelled', async () => {
		const { lines, logger } = captureLogger()
		const baseUrl = await start((_request, response) => {
			response.writeHead(200)
			response.write('x')
		})
		const client = realClient(
			{
				baseUrl,
			},
			logger,
		)
		const controller = new AbortController()
		const response = await client.stream('/x', {
			signal: controller.signal,
		})
		const piped = response.body
			.pipeTo(new WritableStream(), {
				signal: controller.signal,
			})
			.catch((caught: unknown) => caught)

		await sleep(20)
		controller.abort(new Error('shutdown'))
		await piped

		const line = lines.filter((entry) => entry.message === 'http stream')

		expect(line).toHaveLength(1)
		expect(line[0]).toMatchObject({
			args: {
				error: 'aborted',
			},
			level: 'warn',
		})
		expect(line[0]?.args.cancelled).toBeUndefined()
	})

	it('writes the line when the caller aborts and stops reading', async () => {
		const { lines, logger } = captureLogger()
		const baseUrl = await start((_request, response) => {
			response.writeHead(200)
			response.write('x')
		})
		const client = realClient(
			{
				baseUrl,
			},
			logger,
		)
		const controller = new AbortController()

		await client.stream('/x', {
			signal: controller.signal,
		})
		controller.abort()

		expect(lines.at(-1)).toMatchObject({
			args: {
				bytes: 0,
				error: 'aborted',
			},
			level: 'warn',
			message: 'http stream',
		})
	})

	it('logs a cancelled body as info with cancelled: true', async () => {
		const { lines, logger } = captureLogger()
		const duration = vi.fn()

		const baseUrl = await start((_request, response) => {
			response.writeHead(200)
			response.write('x')
		})

		const client = realClient(
			{
				baseUrl,
			},
			logger,
			{
				duration,
			},
		)
		const response = await client.stream('/x')

		await response.body.cancel()

		expect(lines.at(-1)).toEqual({
			args: expect.objectContaining({
				bytes: 0,
				cancelled: true,
			}),
			level: 'info',
			message: 'http stream',
		})
		expect(duration).toHaveBeenLastCalledWith(
			HTTP_STREAM_METRIC,
			expect.any(Number),
			{
				client: 'files',
				outcome: 'cancelled',
			},
		)
	})

	it("rethrows the caller's abort as is, logged as aborted", async () => {
		const { lines, logger } = captureLogger()

		const baseUrl = await start((_request, response) => {
			response.writeHead(200)
			response.write('x')
		})

		const client = realClient(
			{
				baseUrl,
			},
			logger,
		)
		const controller = new AbortController()
		const response = await client.stream('/x', {
			signal: controller.signal,
		})
		const reader = response.body.getReader()

		await reader.read()
		const reason = new Error('shutdown')

		controller.abort(reason)

		await expect(reader.read()).rejects.toBe(reason)
		expect(lines.at(-1)).toEqual({
			args: expect.objectContaining({
				bytes: 1,
				error: 'aborted',
			}),
			level: 'warn',
			message: 'http stream',
		})
	})

	it('writes the stream line once, whatever ends the body', async () => {
		const { lines, logger } = captureLogger()

		const baseUrl = await start((_request, response) => {
			response.end('abc')
		})

		const client = realClient(
			{
				baseUrl,
			},
			logger,
		)
		const response = await client.stream('/x')

		await readText(response.body)
		await response.body.cancel().catch(() => undefined)

		expect(lines.filter((line) => line.message === 'http stream')).toHaveLength(
			1,
		)
	})
})
