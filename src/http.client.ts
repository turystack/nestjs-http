import { randomUUID } from 'node:crypto'

import { isAppError, markLogged } from '@turystack/exceptions'
import {
	type CircuitBreakerInstance,
	type CircuitState,
	createCircuitBreaker,
	type RetryOptions,
	retry,
	withTimeout,
} from '@turystack/nestjs-resilience'

import {
	HttpCircuitOpenError,
	HttpIdleTimeoutError,
	HttpInvalidRequestError,
	HttpInvalidResponseError,
	HttpRangeNotSatisfiableError,
	HttpStatusError,
	HttpTimeoutError,
	HttpUnreachableError,
	HttpUrlNotAllowedError,
} from '@/http.errors.js'
import {
	isMutation,
	isNonIdempotent,
	isValidAccept,
	normalizeHeaders,
	type ResolvedClientOptions,
} from '@/http.options.js'
import type {
	HttpLogger,
	HttpLogLine,
	HttpMethod,
	HttpMetrics,
	HttpQuery,
	HttpRequestOptions,
	HttpResponse,
	HttpStreamLogLine,
	HttpStreamOptions,
	HttpStreamResponse,
} from '@/http.types.js'
import { isAbsoluteUrl, refusalOf, resolveHost } from '@/http.url.js'

/** Name of the metric emitted once per call. */
export const HTTP_METRIC = 'HttpRequest'

/** Name of the metric a `stream` body emits when it ends. */
export const HTTP_STREAM_METRIC = 'HttpStream'

/** Redirects followed by hand on an absolute URL, each hop checked. */
const MAX_REDIRECTS = 5

const REDIRECT_STATUSES = new Set([
	301,
	302,
	303,
	307,
	308,
])

/**
 * Headers that follow a redirect to another origin. The rest stay behind: a
 * credential can sit under any name (`x-api-key`), and the next host is not
 * the one it was meant for.
 */
const CROSS_ORIGIN_HEADERS = new Set([
	'accept',
	'accept-encoding',
	'if-match',
	'if-modified-since',
	'if-none-match',
	'if-range',
	'if-unmodified-since',
	'range',
	'user-agent',
])

/**
 * Origins an absolute-URL client keeps a circuit for. Past it the oldest
 * closed circuit is dropped: links handed in can name any number of hosts.
 */
const MAX_ORIGIN_CIRCUITS = 256

/** What the idle timer rejects with — never seen outside `_watch`. */
const IDLE = Symbol('idle')

/** A body `fetch` accepts. */
type RequestBody = NonNullable<RequestInit['body']>

/** What one attempt brings back before the body is interpreted. */
type RawResponse = {
	headers: Headers
	status: number
	text: string
}

/**
 * Where a call goes. `absolute` is set for an absolute URL: it is checked
 * before every attempt and its redirects are followed by hand.
 */
type Target = {
	absolute?: URL
	url: string
}

/** What a log line may show of where the call went — never the query. */
type View = {
	/** Set for an absolute URL: its path is logged only through `logPath`. */
	absolute?: true
	host?: string
	path?: string
}

/** One attempt, as the verbs and `stream` compose it. */
type AttemptRequest = {
	/** Aborts the response body on a `stream` idle timeout. */
	abort?: AbortController
	accept: readonly number[]
	body: RequestBody | undefined
	headers: Record<string, string>
	method: HttpMethod
	signal?: AbortSignal
	target: Target
	timeout: number
}

/** A `stream` response whose body is still open, with what closes it. */
type OpenStream = {
	abort: AbortController
	release: () => void
	response: Response
}

/** Collaborators of a client, supplied by the module or the testing helper. */
export type HttpClientDependencies = {
	logger: HttpLogger
	/** Read on every call: the metrics service is resolved after boot. */
	metrics?: () => HttpMetrics | undefined
}

function isPlainBody(body: unknown): boolean {
	if (
		typeof body === 'string' ||
		body instanceof URLSearchParams ||
		body instanceof FormData ||
		body instanceof Blob ||
		body instanceof ArrayBuffer
	) {
		return true
	}

	const isArrayBufferView = ArrayBuffer.isView(body)

	return isArrayBufferView
}

/** Worth another attempt: the provider may answer differently next time. */
function isTransient(error: unknown): boolean {
	if (error instanceof HttpStatusError) {
		return error.status >= 500 || error.status === 408 || error.status === 429
	}

	return (
		error instanceof HttpTimeoutError || error instanceof HttpUnreachableError
	)
}

/** Counts toward the circuit: the provider is down, not merely refusing. */
function isProviderFailure(error: unknown): boolean {
	if (error instanceof HttpStatusError) {
		return error.status >= 500
	}

	return (
		error instanceof HttpTimeoutError || error instanceof HttpUnreachableError
	)
}

/**
 * The transport reason behind an unreachable provider — the first `code`
 * down the cause chain (`ECONNREFUSED`, `ENOTFOUND`). Never a message: a
 * message can quote a header value or the URL with its query string.
 */
function causeOf(error: unknown): string | undefined {
	let current: unknown = (
		error as {
			cause?: unknown
		} | null
	)?.cause

	for (let depth = 0; current && depth < 5; depth += 1) {
		const { cause, code } = current as {
			cause?: unknown
			code?: unknown
		}

		if (typeof code === 'string') {
			return code
		}

		current = cause
	}

	return undefined
}

/** A timer delay `setTimeout` honours: 0 to 2^31-1 milliseconds. */
function clampTimer(milliseconds: number): number {
	const isNotANumber = Number.isNaN(milliseconds)

	if (isNotANumber || milliseconds <= 0) {
		return 0
	}

	return Math.min(milliseconds, 2_147_483_647)
}

/** The error's own `code` (a DNS failure's `ENOTFOUND`), else its cause's. */
function codeOf(error: unknown): string | undefined {
	const code = (
		error as {
			code?: unknown
		} | null
	)?.code

	return typeof code === 'string' ? code : causeOf(error)
}

/** The resource length a 416 states: `Content-Range: bytes` star, slash, size. */
function sizeOf(response: Response): number | undefined {
	const match = /^bytes \*\/(\d+)$/i.exec(
		response.headers.get('content-range')?.trim() ?? '',
	)

	return match ? Number(match[1]) : undefined
}

/** A path with the call's query appended — after any query it already has. */
function withQuery(url: string, query: HttpQuery | undefined): string {
	const bare = url.split('#')[0] as string
	const params = new URLSearchParams()

	for (const [key, value] of Object.entries(query ?? {})) {
		if (value !== undefined && value !== null) {
			params.append(key, String(value))
		}
	}

	const search = params.toString()

	if (!search) {
		return bare
	}

	const hasQuery = bare.includes('?')
	const separator = hasQuery ? '&' : '?'

	return `${bare}${separator}${search}`
}

/** The error code a log line and a metric record. */
function errorCode(error: unknown, aborted: boolean): string {
	return (
		(
			error as {
				constructor?: {
					code?: string
				}
			}
		).constructor?.code ?? (aborted ? 'aborted' : 'unexpected')
	)
}

/**
 * The wait a 429 or 503 asks for with `Retry-After`, in milliseconds: delay-seconds or
 * an HTTP-date. `undefined` when absent or unreadable — the backoff applies.
 */
function retryAfterOf(response: Response): number | undefined {
	if (response.status !== 429 && response.status !== 503) {
		return undefined
	}

	const value = response.headers.get('retry-after')?.trim()

	if (!value) {
		return undefined
	}

	const isDelaySeconds = /^\d+$/.test(value)

	if (isDelaySeconds) {
		return Number(value) * 1_000
	}

	// An HTTP-date names its day and month; a bare number with a dot is not one.
	const namesADate = /[a-z]/i.test(value)
	const at = namesADate ? Date.parse(value) : Number.NaN
	const isUnreadable = Number.isNaN(at)

	return isUnreadable ? undefined : Math.max(0, at - Date.now())
}

/** The delay a failure asks for — fed to `retry` as `delayFor`. */
function requestedDelay(error: unknown): number | undefined {
	return error instanceof HttpStatusError
		? error.retryAfterMilliseconds
		: undefined
}

/**
 * undici rejects a request that reached the transport with
 * `TypeError('fetch failed')` and the reason in `cause`. Anything else — an
 * invalid header value, an unparseable URL — is the caller's mistake: not
 * retried, not a provider failure.
 */
function isTransportFailure(error: unknown): boolean {
	return error instanceof TypeError && error.message === 'fetch failed'
}

/**
 * One signal that aborts when any source does — the attempt's timeout, the
 * caller's signal, a stream's own abort — with the reason of whichever fired.
 *
 * Not `AbortSignal.any`: Node keeps every composite it builds reachable from
 * a long-lived source signal, so a caller that reuses one signal (a worker's
 * shutdown signal) grows the heap on every attempt. Here each source holds
 * one `once` listener, removed by `release` when the attempt settles — for a
 * stream, when its body ends.
 */
function linkSignals(...candidates: (AbortSignal | undefined)[]): {
	release: () => void
	signal: AbortSignal
} {
	const sources = candidates.filter(
		(source): source is AbortSignal => source !== undefined,
	)

	if (sources.length === 1) {
		return {
			release: () => undefined,
			signal: sources[0] as AbortSignal,
		}
	}

	const controller = new AbortController()
	const fired = sources.find((source) => source.aborted)

	if (fired) {
		controller.abort(fired.reason)

		return {
			release: () => undefined,
			signal: controller.signal,
		}
	}

	const listeners = sources.map((source) => {
		const onAbort = () => controller.abort(source.reason)

		source.addEventListener('abort', onAbort, {
			once: true,
		})

		return () => source.removeEventListener('abort', onAbort)
	})

	return {
		release: () => {
			for (const remove of listeners) {
				remove()
			}
		},
		signal: controller.signal,
	}
}

/**
 * A named HTTP client on native `fetch`, with retry, timeout and circuit
 * breaker on every call. Injected with `@InjectHttpClient(name)`.
 *
 * Every call writes one log line and emits one metric, whatever its outcome,
 * and fails only with the package's coded errors.
 */
export class HttpClient {
	private readonly _breaker?: CircuitBreakerInstance

	/**
	 * One circuit per origin of an absolute URL: the hosts behind them are
	 * unrelated, and a run of dead links must not cut the client off from a
	 * healthy bucket.
	 */
	private readonly _originBreakers = new Map<string, CircuitBreakerInstance>()

	constructor(
		private readonly _options: ResolvedClientOptions,
		private readonly _dependencies: HttpClientDependencies,
	) {
		// A circuit of this instance's own: two modules that both name a client
		// `stripe` must not trip each other.
		this._breaker = this._createBreaker()
	}

	/** The client's name, as configured. */
	get name(): string {
		return this._options.name
	}

	/**
	 * State of this client's circuit — for its `baseUrl` paths, or for one
	 * origin of its absolute URLs (`'https://bucket.s3.amazonaws.com'`, closed
	 * until a call reaches it). `undefined` when circuits are off.
	 */
	circuitState(origin?: string): CircuitState | undefined {
		if (origin === undefined || !this._breaker) {
			return this._breaker?.state()
		}

		return this._originBreakers.get(origin)?.state() ?? 'closed'
	}

	private _createBreaker(origin?: string): CircuitBreakerInstance | undefined {
		const options = this._options.circuitBreaker

		if (options === false) {
			return undefined
		}

		return createCircuitBreaker(
			origin === undefined
				? `http:${this.name}`
				: `http:${this.name}:${origin}`,
			{
				...options,
				failOn: isProviderFailure,
				onStateChange: ({ from, to }) => this._reportCircuit(from, to, origin),
			},
		)
	}

	/** The circuit a call goes through: its origin's, or the client's. */
	private _breakerFor(target: Target): CircuitBreakerInstance | undefined {
		if (!target.absolute || !this._breaker) {
			return this._breaker
		}

		const origin = target.absolute.origin
		const existing = this._originBreakers.get(origin)

		if (existing) {
			return existing
		}

		if (this._originBreakers.size >= MAX_ORIGIN_CIRCUITS) {
			const entries = [
				...this._originBreakers,
			]
			const [evicted] =
				entries.find(([, breaker]) => breaker.state() === 'closed') ??
				(entries[0] as [
					string,
					CircuitBreakerInstance,
				])

			this._originBreakers.delete(evicted)
		}

		const created = this._createBreaker(origin) as CircuitBreakerInstance

		this._originBreakers.set(origin, created)

		return created
	}

	get<T = unknown>(
		path: string,
		options?: HttpRequestOptions<T>,
	): Promise<HttpResponse<T>> {
		return this.request('GET', path, options)
	}

	head(
		path: string,
		options?: HttpRequestOptions<undefined>,
	): Promise<HttpResponse<undefined>> {
		return this.request('HEAD', path, options)
	}

	post<T = unknown>(
		path: string,
		options?: HttpRequestOptions<T>,
	): Promise<HttpResponse<T>> {
		return this.request('POST', path, options)
	}

	put<T = unknown>(
		path: string,
		options?: HttpRequestOptions<T>,
	): Promise<HttpResponse<T>> {
		return this.request('PUT', path, options)
	}

	patch<T = unknown>(
		path: string,
		options?: HttpRequestOptions<T>,
	): Promise<HttpResponse<T>> {
		return this.request('PATCH', path, options)
	}

	delete<T = unknown>(
		path: string,
		options?: HttpRequestOptions<T>,
	): Promise<HttpResponse<T>> {
		return this.request('DELETE', path, options)
	}

	/** Sends one call — the verb methods are shorthands for this. */
	async request<T = unknown>(
		method: HttpMethod,
		path: string,
		options: HttpRequestOptions<T> = {},
	): Promise<HttpResponse<T>> {
		const startedAt = performance.now()
		const view = this._view(path)
		let attempts = 0
		// The caller's key until the client's own is known: a call refused for it
		// still names it on its line.
		let idempotencyKey = options.idempotencyKey

		// Everything from here on fails inside the try: a call refused before it
		// is sent still leaves its one log line and metric.
		try {
			const headers = {
				...this._options.headers,
				...normalizeHeaders(options.headers),
			}
			idempotencyKey = this._idempotencyKeyFor(method, options)

			if (idempotencyKey !== undefined && this._options.idempotency) {
				headers[this._options.idempotency.header.toLowerCase()] = idempotencyKey
			}

			const accept = options.accept ?? this._options.accept

			const isAcceptValid = isValidAccept(accept)

			if (!isAcceptValid) {
				// A 2xx/3xx here would read as a policy and do nothing.
				throw new HttpInvalidRequestError(this.name, 'invalid_accept')
			}

			const body = this._encodeBody(options.body, headers)
			const target = this._target(path, options.query)
			const timeout = options.timeout ?? this._options.timeout
			const policy = this._retryPolicyFor(method, options, idempotencyKey)

			const send = (attempt: number) => {
				attempts = attempt

				return this._attempt(
					{
						accept,
						body,
						headers,
						method,
						signal: options.signal,
						target,
						timeout,
					},
					async (response, release): Promise<RawResponse> => {
						try {
							return {
								headers: response.headers,
								status: response.status,
								text: await response.text(),
							}
						} finally {
							// The body is read by now: the caller's signal has nothing left
							// to cancel, and a long-lived one must not keep this attempt.
							release()
						}
					},
				)
			}
			const sendAll = () => (policy ? retry(send, policy) : send(1))

			const raw = await this._throughBreaker(
				this._breakerFor(target),
				sendAll,
				() => attempts > 0,
			)
			const data = this._parse<T>(raw, method, options)

			this._report({
				attempts,
				idempotencyKey,
				method,
				route: options.route,
				startedAt,
				status: raw.status,
				view,
			})

			return {
				data,
				headers: raw.headers,
				status: raw.status,
			}
		} catch (error) {
			throw this._failed(error, {
				attempts,
				idempotencyKey,
				method,
				route: options.route,
				signal: options.signal,
				startedAt,
				view,
			})
		}
	}

	/**
	 * GETs a body without reading it: resolves when the headers arrive, with
	 * the body as a `ReadableStream`. A `range` header (`bytes=1048576-`)
	 * resumes a download; `206` and `200` both succeed — a `200` to a range
	 * means the provider sent the whole body.
	 *
	 * `timeout`, retry and the circuit cover the call until the headers: a
	 * body is never retried once handed over. While it is read, a silence
	 * longer than `idleTimeout` between chunks fails it with
	 * `http.idle_timeout`; there is no budget for the whole body. Read the
	 * body to the end or `cancel()` it — an abandoned body holds its
	 * connection and never writes its `http stream` line.
	 */
	async stream(
		path: string,
		options: HttpStreamOptions = {},
	): Promise<HttpStreamResponse> {
		const startedAt = performance.now()
		const view = this._view(path)
		let attempts = 0

		try {
			const headers = {
				// The body as stored: a `Range` counts stored bytes, and a decoder
				// handed the middle of a gzip body fails. A caller may ask otherwise.
				'accept-encoding': 'identity',
				...this._options.headers,
				...normalizeHeaders(options.headers),
			}
			const target = this._target(path, options.query)
			const timeout = options.timeout ?? this._options.timeout
			const idleTimeout = options.idleTimeout ?? this._options.streamIdleTimeout

			if (!(idleTimeout > 0)) {
				// 0 would fail every body not already buffered, at once.
				throw new HttpInvalidRequestError(this.name, 'invalid_idle_timeout')
			}
			const policy = this._retryPolicyFor('GET', options, undefined)

			const send = (attempt: number) => {
				attempts = attempt

				const abort = new AbortController()

				return this._attempt(
					{
						abort,
						// A 4xx body is not worth streaming: the client's `accept` does
						// not apply here.
						accept: [],
						body: undefined,
						headers,
						method: 'GET',
						signal: options.signal,
						target,
						timeout,
					},
					async (response, release, signal): Promise<OpenStream> => {
						// The timeout fired as the headers came: nobody will read this
						// body, so it is closed here and not handed over.
						if (signal.aborted) {
							release()
							await response.body?.cancel().catch(() => undefined)
							signal.throwIfAborted()
						}

						return {
							abort,
							release,
							response,
						}
					},
				)
			}
			const sendAll = () => (policy ? retry(send, policy) : send(1))

			const open = await this._throughBreaker(
				this._breakerFor(target),
				sendAll,
				() => attempts > 0,
			)
			const status = open.response.status

			this._report({
				attempts,
				method: 'GET',
				route: options.route,
				startedAt,
				status,
				view,
			})

			return {
				body: this._watch(open, {
					idleTimeout,
					route: options.route,
					signal: options.signal,
					startedAt,
					status,
					view,
				}),
				headers: open.response.headers,
				status,
			}
		} catch (error) {
			throw this._failed(error, {
				attempts,
				method: 'GET',
				route: options.route,
				signal: options.signal,
				startedAt,
				view,
			})
		}
	}

	/**
	 * Logs a call that failed and returns its error to throw. The `http
	 * request` line is the failure's record: the exception filter of
	 * `nestjs-server` does not log it again.
	 */
	private _failed(
		error: unknown,
		call: {
			attempts: number
			idempotencyKey?: string
			method: HttpMethod
			route?: string
			signal?: AbortSignal
			startedAt: number
			view: View
		},
	): unknown {
		this._report({
			aborted: call.signal?.aborted === true,
			attempts: call.attempts,
			error,
			idempotencyKey: call.idempotencyKey,
			method: call.method,
			route: call.route,
			startedAt: call.startedAt,
			view: call.view,
		})

		const isApplicationError = isAppError(error)

		if (isApplicationError) {
			markLogged(error)
		}

		return error
	}

	private _idempotencyKeyFor(
		method: HttpMethod,
		options: HttpRequestOptions<unknown>,
	): string | undefined {
		const idempotency = this._options.idempotency

		if (options.idempotencyKey !== undefined) {
			if (!idempotency) {
				// The key would be dropped silently — and a retried mutation would
				// go out without the dedupe the caller asked for.
				throw new HttpInvalidRequestError(
					this.name,
					'idempotency_header_missing',
				)
			}

			return options.idempotencyKey
		}

		if (idempotency?.auto) {
			const isMutating = isMutation(method)

			if (isMutating) {
				return randomUUID()
			}
		}

		return undefined
	}

	/**
	 * The retry this call gets, or none. A mutation is retried only when a key
	 * makes it safe or the client accepted the risk with `unsafe`.
	 */
	private _retryPolicyFor(
		method: HttpMethod,
		options: Pick<HttpRequestOptions, 'retry' | 'signal'>,
		idempotencyKey: string | undefined,
	): RetryOptions | undefined {
		const policy = this._options.retry

		if (options.retry === false || policy === false) {
			return undefined
		}

		const isRetriedMethod = policy.methods.includes(method)

		if (!isRetriedMethod) {
			return undefined
		}

		const isUnsafeMethod = isNonIdempotent(method)

		if (
			isUnsafeMethod &&
			idempotencyKey === undefined &&
			policy.unsafe !== true
		) {
			return undefined
		}

		const { methods: _methods, unsafe: _unsafe, ...backoff } = policy

		return {
			...backoff,
			...options.retry,
			delayFor: requestedDelay,
			retryOn: isTransient,
			signal: options.signal,
		}
	}

	private async _throughBreaker<R>(
		breaker: CircuitBreakerInstance | undefined,
		run: () => Promise<R>,
		started: () => boolean,
	): Promise<R> {
		if (!breaker) {
			return run()
		}

		try {
			return await breaker.execute(run)
		} catch (error) {
			// The breaker refused before the first attempt: the circuit is open.
			const hasStarted = started()

			if (!hasStarted) {
				const retryAfterMilliseconds = (
					error as {
						retryAfterMilliseconds?: number
					}
				).retryAfterMilliseconds

				throw new HttpCircuitOpenError(this.name, retryAfterMilliseconds)
			}

			throw error
		}
	}

	/**
	 * One attempt under its timeout: sends the request, refuses a status the
	 * call does not take, and hands the response to `read` — which owns
	 * `release` from then on. `read` runs inside the budget: a verb reads the
	 * whole body there; `stream` returns at once and releases when its body
	 * ends.
	 */
	private async _attempt<R>(
		request: AttemptRequest,
		read: (
			response: Response,
			release: () => void,
			signal: AbortSignal,
		) => Promise<R>,
	): Promise<R> {
		let timeoutSignal: AbortSignal | undefined

		try {
			return await withTimeout(
				async (signal) => {
					timeoutSignal = signal

					const linked = linkSignals(
						signal,
						request.signal,
						request.abort?.signal,
					)
					let handedOver = false

					try {
						const response = await this._send(request, linked.signal, signal)

						// An accepted status is an answer, not a failure: read like a 2xx,
						// so it is neither retried nor counted by the circuit.
						let isAnswer = response.ok

						if (!isAnswer) {
							isAnswer = request.accept.includes(response.status)
						}

						if (!isAnswer) {
							// Discarded unread: the body stays out of the error and the log —
							// it can hold a credential (an OAuth answer, a presigned link).
							await response.body?.cancel().catch(() => undefined)

							if (response.status === 416) {
								throw new HttpRangeNotSatisfiableError(
									this.name,
									sizeOf(response),
								)
							}

							throw new HttpStatusError(
								this.name,
								response.status,
								retryAfterOf(response),
							)
						}

						handedOver = true

						return await read(response, linked.release, linked.signal)
					} finally {
						if (!handedOver) {
							linked.release()
						}
					}
				},
				request.timeout,
				this.name,
			)
		} catch (error) {
			if (
				error instanceof HttpStatusError ||
				error instanceof HttpRangeNotSatisfiableError ||
				error instanceof HttpInvalidRequestError ||
				error instanceof HttpUrlNotAllowedError ||
				error instanceof HttpUnreachableError ||
				request.signal?.aborted
			) {
				throw error
			}

			if (timeoutSignal?.aborted) {
				throw new HttpTimeoutError(this.name, request.timeout)
			}

			// The transport failed, before the response or while reading its body.
			// Only the code is kept: the raw chain can quote the URL.
			throw new HttpUnreachableError(this.name, causeOf(error))
		}
	}

	/**
	 * `fetch` for one attempt. An absolute URL is checked before it is sent and
	 * its redirects are followed here, hop by hop: fetch would follow them to
	 * any host — a private one included — unchecked. Only `GET` and `HEAD`
	 * follow; any other method gets the 3xx as an `http.status`.
	 */
	private async _send(
		request: AttemptRequest,
		signal: AbortSignal,
		timeout: AbortSignal,
	): Promise<Response> {
		let current = request.target.absolute
		let url = request.target.url
		let headers = request.headers

		for (let hop = 0; ; hop += 1) {
			if (current) {
				await this._assertPublic(current)
			}

			let response: Response

			try {
				response = await fetch(url, {
					body: request.body,
					dispatcher: this._options.dispatcher,
					headers,
					method: request.method,
					redirect: current ? 'manual' : 'follow',
					signal,
				})
			} catch (error) {
				// fetch refused to build the request — nothing was sent. Its message
				// quotes the offending value, so it is replaced, not kept.
				if (!timeout.aborted && !request.signal?.aborted) {
					const isTransport = isTransportFailure(error)

					if (!isTransport) {
						throw new HttpInvalidRequestError(this.name)
					}
				}

				throw error
			}

			const location = response.headers.get('location')

			if (!current || location === null) {
				return response
			}

			const isRedirect = REDIRECT_STATUSES.has(response.status)

			if (
				!isRedirect ||
				(request.method !== 'GET' && request.method !== 'HEAD') ||
				hop >= MAX_REDIRECTS
			) {
				return response
			}

			let next: URL

			try {
				next = new URL(location, current)
			} catch {
				return response
			}

			await response.body?.cancel().catch(() => undefined)
			this._assertAllowed(next)

			if (next.origin !== current.origin) {
				headers = Object.fromEntries(
					Object.entries(headers).filter(([name]) =>
						CROSS_ORIGIN_HEADERS.has(name),
					),
				)
			}

			current = next
			url = next.href
		}
	}

	/** Refuses, before any network, an absolute URL its client does not take. */
	private _assertAllowed(url: URL): void {
		const policy = this._options.absoluteUrls

		if (!policy) {
			throw new HttpInvalidRequestError(this.name, 'absolute_url')
		}

		const refusal = refusalOf(url, policy)

		if (refusal !== undefined) {
			throw new HttpUrlNotAllowedError(this.name, refusal)
		}
	}

	/**
	 * Refuses a hostname that resolves to a private address. Run before every
	 * attempt and every redirect hop, inside the attempt's timeout. A name
	 * that does not resolve is `http.unreachable` with the resolver's code.
	 */
	private async _assertPublic(url: URL): Promise<void> {
		const policy = this._options.absoluteUrls

		if (!policy) {
			return
		}

		let verdict: Awaited<ReturnType<typeof resolveHost>>

		try {
			verdict = await resolveHost(url, policy)
		} catch (error) {
			throw new HttpUnreachableError(this.name, codeOf(error))
		}

		if (verdict === 'none') {
			throw new HttpUnreachableError(this.name, 'ENOTFOUND')
		}

		if (verdict === 'private') {
			throw new HttpUrlNotAllowedError(this.name, 'private_host')
		}
	}

	/**
	 * The body of a `stream`, watched: a silence over `idleTimeout` while the
	 * reader waits aborts the connection with `http.idle_timeout`; a broken
	 * connection is `http.unreachable`; a caller's abort is rethrown as is.
	 * Pulled on demand (`highWaterMark: 0`), so the idle timer runs only while
	 * the reader waits on the provider, never while the reader is busy.
	 * Whatever ends the body writes its `http stream` line, once.
	 */
	private _watch(
		open: OpenStream,
		call: {
			idleTimeout: number
			route?: string
			signal?: AbortSignal
			startedAt: number
			status: number
			view: View
		},
	): ReadableStream<Uint8Array> {
		let bytes = 0
		let ended = false

		const onAbort = () =>
			end({
				error: call.signal?.reason,
			})
		const end = (outcome: { cancelled?: true; error?: unknown }) => {
			if (ended) {
				return
			}

			ended = true
			call.signal?.removeEventListener('abort', onAbort)
			open.release()
			this._reportStream({
				...call,
				...outcome,
				bytes,
			})
		}

		if (!open.response.body) {
			// No body (204): nothing to wait for, so it ends now — a caller that
			// never reads it still leaves its line.
			end({})

			return new ReadableStream<Uint8Array>({
				start: (controller) => controller.close(),
			})
		}

		const reader = open.response.body.getReader()

		// A caller that aborts and stops reading still gets its line, now.
		call.signal?.addEventListener('abort', onAbort, {
			once: true,
		})

		return new ReadableStream<Uint8Array>(
			{
				cancel: async (reason) => {
					// After the caller's abort the line is already written, as an abort.
					end({
						cancelled: true,
					})
					await reader.cancel(reason).catch(() => undefined)
				},
				pull: async (controller) => {
					let timer: ReturnType<typeof setTimeout> | undefined

					try {
						const chunk = await Promise.race([
							reader.read(),
							new Promise<never>((_, reject) => {
								timer = setTimeout(
									() => reject(IDLE),
									clampTimer(call.idleTimeout),
								)
							}),
						])

						if (chunk.done) {
							end({})
							controller.close()

							return
						}

						bytes += chunk.value.byteLength
						controller.enqueue(chunk.value)
					} catch (caught) {
						const error = this._bodyError(caught, call)

						// Closes the connection: a provider gone silent keeps the socket.
						open.abort.abort()
						await reader.cancel().catch(() => undefined)
						end({
							error,
						})

						const isApplicationError = isAppError(error)

						if (isApplicationError) {
							markLogged(error)
						}

						controller.error(error)
					} finally {
						clearTimeout(timer)
					}
				},
			},
			{
				highWaterMark: 0,
			},
		)
	}

	/** The coded error a failed body read becomes. */
	private _bodyError(
		caught: unknown,
		call: {
			idleTimeout: number
			signal?: AbortSignal
		},
	): unknown {
		if (caught === IDLE) {
			return new HttpIdleTimeoutError(this.name, call.idleTimeout)
		}

		if (call.signal?.aborted) {
			return call.signal.reason
		}

		return new HttpUnreachableError(this.name, causeOf(caught))
	}

	private _parse<T>(
		raw: RawResponse,
		method: HttpMethod,
		options: HttpRequestOptions<T>,
	): T {
		let data: unknown

		const contentType = raw.headers.get('content-type')

		if (method === 'HEAD' || raw.text === '') {
			data = undefined
		} else if (contentType === null) {
			// No declared type: JSON when it parses, the text otherwise.
			try {
				data = JSON.parse(raw.text)
			} catch {
				data = raw.text
			}
		} else {
			const isJsonType = /[/+]json\b/i.test(contentType)

			if (isJsonType) {
				try {
					data = JSON.parse(raw.text)
				} catch {
					throw new HttpInvalidResponseError(this.name)
				}
			} else {
				data = raw.text
			}
		}

		if (!options.schema) {
			return data as T
		}

		const parsed = options.schema.safeParse(data)

		if (!parsed.success) {
			throw new HttpInvalidResponseError(this.name)
		}

		return parsed.data
	}

	private _encodeBody(
		body: unknown,
		headers: Record<string, string>,
	): RequestBody | undefined {
		if (body === undefined) {
			return undefined
		}

		if (body instanceof ReadableStream) {
			// A stream is consumed by the first attempt; a retry would send nothing.
			// Pass a Blob or a buffer instead.
			throw new HttpInvalidRequestError(this.name, 'stream_body')
		}

		const isPlain = isPlainBody(body)

		if (isPlain) {
			return body as RequestBody
		}

		headers['content-type'] ??= 'application/json'

		return JSON.stringify(body)
	}

	/**
	 * Where a call goes: a path under the `baseUrl`, or an absolute URL on a
	 * client with `absoluteUrls` — refused here, before any attempt, when its
	 * scheme, credentials or host say so. The absolute URL is sent as given:
	 * re-serialising it could change the bytes a signature covers.
	 */
	private _target(path: string, query: HttpQuery | undefined): Target {
		const isAbsolute = isAbsoluteUrl(path)

		if (isAbsolute) {
			if (!this._options.absoluteUrls) {
				throw new HttpInvalidRequestError(this.name, 'absolute_url')
			}

			let absolute: URL

			try {
				absolute = new URL(path)
			} catch {
				throw new HttpInvalidRequestError(this.name, 'invalid_url')
			}

			this._assertAllowed(absolute)

			return {
				absolute,
				url: withQuery(path, query),
			}
		}

		const baseUrl = this._options.baseUrl

		if (baseUrl === undefined) {
			throw new HttpInvalidRequestError(this.name, 'base_url_missing')
		}

		const isRooted = path.startsWith('/')
		const relativePath = isRooted ? path : `/${path}`

		return {
			url: withQuery(`${baseUrl}${relativePath}`, query),
		}
	}

	/**
	 * What the log line may show of where a call went: the path without query
	 * or fragment, and the host of an absolute URL. Built before anything is
	 * checked, so a refused call is logged without its query too.
	 */
	private _view(path: string): View {
		const isAbsolute = isAbsoluteUrl(path)

		if (!isAbsolute) {
			return {
				path: path.split(/[?#]/)[0] as string,
			}
		}

		try {
			const url = new URL(path)

			return {
				absolute: true,
				host: url.host,
				path: url.pathname,
			}
		} catch {
			// Unreadable: nothing of it is safe to log.
			return {}
		}
	}

	/**
	 * What the log line shows of the path: the call's `route` when it has one,
	 * otherwise the path without query or fragment, through `logPath`. An
	 * absolute URL's path is logged only through a `logPath` function: a link
	 * from a third party can carry its token in the path (`/webhooks/<id>/<token>`)
	 * and the client cannot know the shape. A redaction that throws or returns
	 * no string drops the path rather than risk the raw one.
	 */
	private _loggedPath(view: View, route: string | undefined) {
		if (route !== undefined) {
			return route
		}

		const logPath = this._options.logPath
		const path = view.path

		if (logPath === false || path === undefined) {
			return undefined
		}

		if (typeof logPath !== 'function') {
			return view.absolute ? undefined : path
		}

		try {
			const redacted = logPath(path)

			return typeof redacted === 'string' ? redacted : undefined
		} catch {
			return undefined
		}
	}

	/**
	 * One line per circuit transition, so ops can see the provider flap — with
	 * the `host` when the circuit is an absolute URL's origin.
	 */
	private _reportCircuit(
		from: CircuitState,
		to: CircuitState,
		origin?: string,
	): void {
		const line = {
			client: this.name,
			from,
			...(origin !== undefined && {
				host: new URL(origin).host,
			}),
			state: to,
		}

		if (to === 'open') {
			this._dependencies.logger.warn('http circuit', line)
		} else {
			this._dependencies.logger.info('http circuit', line)
		}
	}

	/** One log line and one metric for the call, whatever its outcome. */
	private _report(call: {
		aborted?: boolean
		attempts: number
		error?: unknown
		idempotencyKey?: string
		method: HttpMethod
		route?: string
		startedAt: number
		status?: number
		view: View
	}): void {
		const error = call.error
		const code =
			error === undefined ? undefined : errorCode(error, call.aborted === true)
		const status =
			error instanceof HttpStatusError ||
			error instanceof HttpRangeNotSatisfiableError
				? error.status
				: call.status
		const path = this._loggedPath(call.view, call.route)
		const retryAfterMilliseconds =
			error instanceof HttpStatusError || error instanceof HttpCircuitOpenError
				? error.retryAfterMilliseconds
				: undefined
		const line: HttpLogLine = {
			attempt: call.attempts,
			client: this.name,
			duration_milliseconds: Math.round(performance.now() - call.startedAt),
			// No headers: a credential can sit under any name (x-api-key, …).
			...(call.view.host !== undefined && {
				host: call.view.host,
			}),
			// The dedupe key the provider saw: not a credential, so it is logged.
			...(call.idempotencyKey !== undefined && {
				idempotency_key: call.idempotencyKey,
			}),
			method: call.method,
			...(path !== undefined && {
				path,
			}),
			...(status !== undefined && {
				status,
			}),
			...(code !== undefined && {
				error: code,
			}),
			...((error instanceof HttpUnreachableError ||
				error instanceof HttpInvalidRequestError ||
				error instanceof HttpUrlNotAllowedError) &&
				typeof error.cause === 'string' && {
					cause: error.cause,
				}),
			...(error instanceof HttpTimeoutError && {
				timeout_milliseconds: error.timeoutMilliseconds,
			}),
			...(retryAfterMilliseconds !== undefined && {
				retry_after_milliseconds: retryAfterMilliseconds,
			}),
		}

		if (error === undefined) {
			this._dependencies.logger.info('http request', line)
		} else if (
			code === 'aborted' ||
			error instanceof HttpRangeNotSatisfiableError ||
			error instanceof HttpUrlNotAllowedError ||
			(error instanceof HttpStatusError && error.status < 500)
		) {
			this._dependencies.logger.warn('http request', line)
		} else {
			this._dependencies.logger.error('http request', line)
		}

		this._emit(HTTP_METRIC, line.duration_milliseconds, {
			client: this.name,
			method: call.method,
			status: String(status ?? code),
		})
	}

	/**
	 * The second line of a `stream`: written when its body ends — read to the
	 * end (`info`), cancelled by its reader (`info`, `cancelled: true`),
	 * aborted by the caller's signal (`warn`) or failed (`error`). The call's
	 * `http request` line came when the headers did; a call that failed
	 * before them has that line only.
	 */
	private _reportStream(body: {
		bytes: number
		cancelled?: true
		error?: unknown
		idleTimeout: number
		route?: string
		signal?: AbortSignal
		startedAt: number
		status: number
		view: View
	}): void {
		const error = body.error
		const code =
			error === undefined
				? undefined
				: errorCode(error, body.signal?.aborted === true)
		const path = this._loggedPath(body.view, body.route)
		const line: HttpStreamLogLine = {
			bytes: body.bytes,
			...(body.cancelled && {
				cancelled: true,
			}),
			...(error instanceof HttpUnreachableError &&
				typeof error.cause === 'string' && {
					cause: error.cause,
				}),
			client: this.name,
			duration_milliseconds: Math.round(performance.now() - body.startedAt),
			...(code !== undefined && {
				error: code,
			}),
			...(body.view.host !== undefined && {
				host: body.view.host,
			}),
			...(error instanceof HttpIdleTimeoutError && {
				idle_timeout_milliseconds: error.idleTimeoutMilliseconds,
			}),
			method: 'GET',
			...(path !== undefined && {
				path,
			}),
			status: body.status,
		}

		if (code === undefined) {
			this._dependencies.logger.info('http stream', line)
		} else if (code === 'aborted') {
			this._dependencies.logger.warn('http stream', line)
		} else {
			this._dependencies.logger.error('http stream', line)
		}

		this._emit(HTTP_STREAM_METRIC, line.duration_milliseconds, {
			client: this.name,
			outcome: code ?? (body.cancelled ? 'cancelled' : 'complete'),
		})
	}

	private _emit(
		name: string,
		milliseconds: number,
		dimensions: Record<string, string>,
	): void {
		try {
			this._dependencies.metrics?.()?.duration(name, milliseconds, dimensions)
		} catch {
			// Metrics must never break a call.
		}
	}
}
