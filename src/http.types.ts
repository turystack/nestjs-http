import type {
	CircuitBreakerOptions,
	RetryOptions,
} from '@turystack/nestjs-resilience'

/** HTTP methods a client sends. */
export type HttpMethod =
	| 'DELETE'
	| 'GET'
	| 'HEAD'
	| 'OPTIONS'
	| 'PATCH'
	| 'POST'
	| 'PUT'

/**
 * Retry policy of a client. The backoff options are `RetryOptions` from
 * `@turystack/nestjs-resilience`, under the same names. `Retry-After` and the
 * call's `signal` are wired by the client itself.
 */
export type HttpRetryOptions = Omit<
	RetryOptions,
	'delayFor' | 'retryOn' | 'signal'
> & {
	/**
	 * Methods that are retried. Defaults to `['GET', 'HEAD', 'PUT', 'DELETE']`,
	 * the idempotent ones (RFC 9110). `POST` or `PATCH` here require
	 * `idempotency` on the client, or `unsafe: true` — checked at boot.
	 */
	methods?: HttpMethod[]
	/**
	 * Accepts retrying `POST`/`PATCH` without an idempotency key: the provider
	 * takes none, and a duplicate is a risk taken knowingly.
	 */
	unsafe?: boolean
}

/** Per-call retry override: the backoff, never the method policy. */
export type HttpCallRetryOptions = Omit<HttpRetryOptions, 'methods' | 'unsafe'>

/** Circuit breaker of a client — one circuit per client, named after it. */
export type HttpCircuitBreakerOptions = Omit<
	CircuitBreakerOptions,
	'failOn' | 'name'
>

/** How a client makes a retried mutation safe at the provider. */
export type HttpIdempotencyOptions = {
	/**
	 * Generates one key per call and sends the same key on every attempt.
	 * Defaults to `false`: only a call that passes `idempotencyKey` sends one.
	 */
	auto?: boolean
	/** The provider's header, e.g. `'Idempotency-Key'`. */
	header: string
}

/**
 * A request dispatcher for `fetch` (undici's `Dispatcher`): a proxy agent, a
 * tuned pool or, in tests, a `MockAgent`.
 */
export type HttpDispatcher = NonNullable<RequestInit['dispatcher']>

/** Options every client inherits — `HttpModule.forRoot({ defaults })`. */
export type HttpClientDefaults = {
	/** Circuit breaker, or `false` to disable it. */
	circuitBreaker?: HttpCircuitBreakerOptions | false
	/** Dispatcher handed to `fetch`. Defaults to the global one. */
	dispatcher?: HttpDispatcher
	/** Headers sent on every request; a call's headers win on conflict. */
	headers?: Record<string, string>
	/** Retry policy, or `false` to disable retry. */
	retry?: HttpRetryOptions | false
	/**
	 * Longest silence between two chunks of a `stream` body, in milliseconds, before the
	 * body fails with `http.idle_timeout`. Defaults to `30_000`.
	 */
	streamIdleTimeout?: number
	/** Budget of one attempt, in milliseconds. Defaults to `10_000`. */
	timeout?: number
}

/**
 * What the log line shows of a call's path: `true` the path without its query
 * string, `false` nothing, or a function that redacts it.
 */
export type HttpLogPath = boolean | ((path: string) => string)

/**
 * Resolves a hostname to its IP addresses, for the private-host check of an
 * absolute URL. Defaults to `dns.lookup(hostname, { all: true })`.
 */
export type HttpHostLookup = (hostname: string) => Promise<readonly string[]>

/**
 * Lets a client take absolute URLs (a presigned URL, a link to a third-party
 * file) beside its `baseUrl` paths. Off unless set: without it an absolute URL
 * fails with `http.invalid_request`.
 */
export type HttpAbsoluteUrlOptions = {
	/**
	 * Hosts the URL may point at — exact names, or `'*.example.com'` for any
	 * subdomain (not the apex). Absent, any host passes the private-host check.
	 */
	allowHosts?: readonly string[]
	/**
	 * Refuses a host that is, or resolves to, a loopback, private, link-local
	 * (cloud metadata), CGNAT, multicast or reserved address. Defaults to
	 * `true`; `false` for a local MinIO in development.
	 */
	blockPrivateHosts?: boolean
	/** Resolver for the private-host check — a test stubs it. */
	lookup?: HttpHostLookup
	/** Schemes accepted. Defaults to `['https']`. */
	protocols?: readonly ('http' | 'https')[]
}

/** One named client — `HttpModule.forFeature(name, options)`. */
export type HttpClientOptions = HttpClientDefaults & {
	/**
	 * Absolute URLs this client accepts, and the guard they pass. A client may
	 * have it instead of a `baseUrl`, or beside one.
	 */
	absoluteUrls?: HttpAbsoluteUrlOptions
	/**
	 * Prefix of every path, e.g. `'https://viacep.com.br/ws'`. Required unless
	 * the client has `absoluteUrls`.
	 */
	baseUrl?: string
	/**
	 * Provider statuses (4xx) every call of this client takes as an answer
	 * instead of an error. A call's `accept` replaces it. Checked at boot.
	 */
	accept?: readonly number[]
	/** Idempotency key header and policy for retried mutations. */
	idempotency?: HttpIdempotencyOptions
	/**
	 * The path in the log line. Defaults to `true`: the path, without its query
	 * string. `false` leaves it out — a webhook whose path is the secret
	 * (Slack `/services/T/B/<secret>`). A function receives the path without
	 * its query and returns what to log (Telegram `/bot<token>/…`). A call's
	 * `route` wins over it.
	 */
	logPath?: HttpLogPath
}

/** Options of `HttpModule.forRoot` — optional, app-wide. */
export type HttpModuleOptions = {
	/** Options every client inherits; a client's own options win. */
	defaults?: HttpClientDefaults
}

/**
 * A Zod-compatible schema: anything with `safeParse`. Typed structurally so
 * the package does not depend on Zod.
 */
export type HttpResponseSchema<T> = {
	safeParse(data: unknown):
		| {
				data: T
				success: true
		  }
		| {
				error: unknown
				success: false
		  }
}

/** Query string values; `null` and `undefined` entries are dropped. */
export type HttpQuery = Record<
	string,
	boolean | number | string | null | undefined
>

/** Options of one call; each one overrides the client's. */
export type HttpRequestOptions<T = unknown> = {
	/**
	 * Provider statuses (4xx only) that come back as a response instead of
	 * an `HttpStatusError` — e.g. `[402]` for a declined card. The body is
	 * parsed and validated by `schema` like a 2xx; the status is never retried
	 * and never counts toward the circuit. Replaces the client's `accept`.
	 */
	accept?: readonly number[]
	/**
	 * Request body. A plain object or array is sent as JSON; a string,
	 * `URLSearchParams`, `FormData`, `Blob` or buffer is sent as is.
	 */
	body?: unknown
	/** Headers of this call, merged over the client's. */
	headers?: Record<string, string>
	/**
	 * Idempotency key of this call — the operation's own id, such as a
	 * `payment_id`. Overrides `idempotency.auto`. Requires the client's
	 * `idempotency.header`.
	 */
	idempotencyKey?: string
	/** Query string, appended to the path; `null`/`undefined` entries dropped. */
	query?: HttpQuery
	/** Backoff override, or `false` to disable retry for this call. */
	retry?: HttpCallRetryOptions | false
	/**
	 * The path's template, e.g. `'/v1/customers/:id'`. Logged in place of the
	 * filled-in path: one shape per endpoint, and a token in the path stays out
	 * of the log. Wins over the client's `logPath`.
	 */
	route?: string
	/** Validates the response body and types `response.data` from it. */
	schema?: HttpResponseSchema<T>
	/** Cancels the call from the caller's side. */
	signal?: AbortSignal
	/** Budget of one attempt, in milliseconds. */
	timeout?: number
}

/** Options of one `stream` call; each one overrides the client's. */
export type HttpStreamOptions = Pick<
	HttpRequestOptions,
	'headers' | 'query' | 'retry' | 'route' | 'signal'
> & {
	/** Longest silence between two chunks, in milliseconds — overrides `streamIdleTimeout`. */
	idleTimeout?: number
	/** Budget of one attempt until the response headers arrive, in milliseconds. */
	timeout?: number
}

/** A `stream` response: status and headers read, the body not yet. */
export type HttpStreamResponse = {
	/**
	 * The body, chunk by chunk. Read it to the end or `cancel()` it: an
	 * abandoned body holds its connection.
	 */
	body: ReadableStream<Uint8Array>
	/** Response headers — `content-range`, `content-length`, `etag`. */
	headers: Headers
	/** HTTP status: `206` for a range honoured, `200` for the whole body. */
	status: number
}

/** A successful response — a 2xx, or a status the call's `accept` lists. */
export type HttpResponse<T = unknown> = {
	/** Parsed body: JSON when the response says so, text otherwise. */
	data: T
	/** Response headers. */
	headers: Headers
	/** HTTP status: 2xx, or one of the call's `accept`. */
	status: number
}

/**
 * Names of the configured clients, for module augmentation: it types the name
 * of `HttpModule.forFeature` and `@InjectHttpClient`. Without it any string
 * is accepted.
 *
 * @example
 * ```ts
 * declare module '@turystack/nestjs-http' {
 *   interface HttpClientRegistry {
 *     stripe: true
 *     viacep: true
 *   }
 * }
 * ```
 */
export interface HttpClientRegistry {}

/** A configured client name; any string before augmentation. */
export type HttpClientName = keyof HttpClientRegistry extends never
	? string
	: keyof HttpClientRegistry & string

/** The log line of one call — what `LoggerService` receives; snake_case keys. */
export type HttpLogLine = {
	attempt: number
	/**
	 * Why the call failed, as a fixed code: the transport reason when
	 * unreachable (`ECONNREFUSED`), what made a request invalid
	 * (`stream_body`, `idempotency_header_missing`), or why a URL was refused
	 * (`private_host`).
	 */
	cause?: string
	client: string
	duration_milliseconds: number
	/** The error code when the call failed, e.g. `http.timeout`. */
	error?: string
	/** The host of an absolute URL; absent on a `baseUrl` path. */
	host?: string
	/**
	 * The call's idempotency key — the caller's `idempotencyKey` or the one
	 * `idempotency.auto` generated; also on a call refused before it was sent
	 * (`idempotency_header_missing`). Absent when the call has none.
	 */
	idempotency_key?: string
	method: HttpMethod
	/**
	 * The call's `route`, or the path as the client's `logPath` shows it —
	 * never with its query string; absent with `logPath: false`.
	 */
	path?: string
	/**
	 * The wait asked for, in milliseconds: the provider's `Retry-After` on
	 * `http.status`, the circuit's remaining open time on `http.circuit_open`.
	 */
	retry_after_milliseconds?: number
	/** The provider's HTTP status, when it answered. */
	status?: number
	/** The attempt's budget, on `http.timeout`. */
	timeout_milliseconds?: number
}

/**
 * The line a `stream` body writes when it ends — read to the end, cancelled
 * or failed. The call's own `http request` line came when the headers did.
 */
export type HttpStreamLogLine = {
	/** Body bytes handed to the reader. */
	bytes: number
	/** The body was cancelled by its reader before the end. */
	cancelled?: true
	/** The transport code when the connection broke (`ECONNRESET`). */
	cause?: string
	client: string
	/** From the call's start to the body's end, in milliseconds. */
	duration_milliseconds: number
	/** The error code when the body failed, e.g. `http.idle_timeout`. */
	error?: string
	host?: string
	/** The silence allowed between chunks, on `http.idle_timeout`. */
	idle_timeout_milliseconds?: number
	method: HttpMethod
	path?: string
	status: number
}

/** The subset of `LoggerService` the client logs through. */
export type HttpLogger = {
	error(message: string, args?: unknown): void
	info(message: string, args?: unknown): void
	warn(message: string, args?: unknown): void
}

/** The subset of `MetricsService` the client emits through. */
export type HttpMetrics = {
	duration(
		name: string,
		milliseconds: number,
		dimensions?: Record<string, string>,
	): void
}
