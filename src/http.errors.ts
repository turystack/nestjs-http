import {
	BadGatewayError,
	GatewayTimeoutError,
	InternalServerError,
	ServiceUnavailableError,
	UnprocessableEntityError,
} from '@turystack/exceptions'

/*
 * Each class carries the stable code `http.<name>` on its instance `code` and
 * a human `message`, keeping its category's status and `instanceof`
 * (`BadGatewayError`…) — the `access.unauthorized` contract of
 * `@turystack/exceptions`. `nestjs-server` spreads `metadata` into the API's
 * error body, so there is none: the client's name, the provider's status, our
 * timeout budget sit on plain fields, for the log line — never a response
 * body, a header or a URL anywhere. No class keeps a raw error as `cause`: a
 * transport message can quote a URL with its query string, or a header value.
 */

/** An attempt exceeded its budget. HTTP 504, code `http.timeout`. */
export class HttpTimeoutError extends GatewayTimeoutError {
	static readonly code = 'http.timeout'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	/** The attempt's budget, in milliseconds — for the log line, not the API body. */
	readonly timeoutMilliseconds: number

	constructor(client: string, timeoutMilliseconds: number) {
		super(
			'The external service did not answer in time.',
			undefined,
			HttpTimeoutError.code,
		)
		this.client = client
		this.timeoutMilliseconds = timeoutMilliseconds
	}
}

/**
 * The client's circuit is open: the provider failed recently and the call was
 * not sent. HTTP 503, code `http.circuit_open`; the time left before a trial
 * call is in `retryAfterMilliseconds`, kept out of `metadata` like every other detail.
 */
export class HttpCircuitOpenError extends ServiceUnavailableError {
	static readonly code = 'http.circuit_open'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	/**
	 * Time until the circuit lets a trial call through, in milliseconds — for the log
	 * line, not the API body; `undefined` while a trial is already running.
	 */
	readonly retryAfterMilliseconds?: number

	constructor(client: string, retryAfterMilliseconds?: number) {
		super(
			'The external service is temporarily unavailable.',
			undefined,
			HttpCircuitOpenError.code,
		)
		this.client = client

		if (retryAfterMilliseconds !== undefined) {
			this.retryAfterMilliseconds = retryAfterMilliseconds
		}
	}
}

/**
 * The provider answered with a status outside 2xx. HTTP 502, code
 * `http.status`; the provider's status is in `status`, kept out of
 * `metadata` so it never reaches our API's error body.
 */
export class HttpStatusError extends BadGatewayError {
	static readonly code = 'http.status'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	/** The provider's HTTP status. */
	readonly status: number
	/**
	 * The wait the provider asked for with `Retry-After` on a 429 or 503, in
	 * milliseconds; `undefined` when it sent none or an unreadable one.
	 */
	readonly retryAfterMilliseconds?: number

	constructor(client: string, status: number, retryAfterMilliseconds?: number) {
		super(
			'The external service answered with an error.',
			undefined,
			HttpStatusError.code,
		)
		this.client = client
		this.status = status

		if (retryAfterMilliseconds !== undefined) {
			this.retryAfterMilliseconds = retryAfterMilliseconds
		}
	}
}

/**
 * The response body did not match the call's schema, or was not the JSON it
 * claimed to be. HTTP 502, code `http.invalid_response`.
 */
export class HttpInvalidResponseError extends BadGatewayError {
	static readonly code = 'http.invalid_response'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	constructor(client: string) {
		super(
			'The external service sent an unexpected response.',
			undefined,
			HttpInvalidResponseError.code,
		)
		this.client = client
	}
}

/**
 * The provider could not be reached — DNS, refused or reset connection, TLS.
 * HTTP 502, code `http.unreachable`.
 *
 * `cause` is the transport code only (`ECONNREFUSED`, `ENOTFOUND`), never
 * the raw error: its message can quote the URL with its query string.
 */
export class HttpUnreachableError extends BadGatewayError {
	static readonly code = 'http.unreachable'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	constructor(client: string, cause?: string) {
		super(
			'The external service could not be reached.',
			undefined,
			HttpUnreachableError.code,
		)
		this.client = client

		if (cause !== undefined) {
			this.cause = cause
		}
	}
}

/**
 * The request could not be sent as composed — `fetch` refused it (an invalid
 * header value, a URL it cannot send), or the call itself is malformed (a
 * stream body, an `idempotencyKey` on a client without `idempotency`).
 * Nothing left the process. HTTP 500, code `http.invalid_request`: the
 * request was composed by our own code, so it is our bug — not the
 * provider's (502) and not our API caller's (400).
 *
 * `cause` names the call's mistake with a fixed code (`stream_body`,
 * `idempotency_header_missing`); a `fetch` refusal has none. Nothing comes
 * from undici: its message quotes the offending value, often a credential.
 */
export class HttpInvalidRequestError extends InternalServerError {
	static readonly code = 'http.invalid_request'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	constructor(client: string, cause?: HttpInvalidRequestCause) {
		super(
			'The request to the external service could not be sent.',
			undefined,
			HttpInvalidRequestError.code,
		)
		this.client = client

		if (cause !== undefined) {
			this.cause = cause
		}
	}
}

/** What made a call invalid before it was sent. */
export type HttpInvalidRequestCause =
	/** An absolute URL on a client without `absoluteUrls`. */
	| 'absolute_url'
	/** A path on a client with no `baseUrl` to prefix it. */
	| 'base_url_missing'
	/** A `stream` call's `idleTimeout` that is not a positive number. */
	| 'invalid_idle_timeout'
	/** An absolute URL the URL parser cannot read. */
	| 'invalid_url'
	/** A call's `accept` lists a status outside 400–499. */
	| 'invalid_accept'
	/** `idempotencyKey` on a client with no `idempotency.header`. */
	| 'idempotency_header_missing'
	/** A `ReadableStream` body: the first attempt would consume it. */
	| 'stream_body'

/**
 * A body read with `stream` went silent for longer than its idle timeout; the
 * connection is closed. HTTP 504, code `http.idle_timeout`. The bytes already
 * read stand: resume with a `Range` from the next offset.
 */
export class HttpIdleTimeoutError extends GatewayTimeoutError {
	static readonly code = 'http.idle_timeout'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	/** The silence allowed between chunks, in milliseconds. */
	readonly idleTimeoutMilliseconds: number

	constructor(client: string, idleTimeoutMilliseconds: number) {
		super(
			'The external service stopped sending data.',
			undefined,
			HttpIdleTimeoutError.code,
		)
		this.client = client
		this.idleTimeoutMilliseconds = idleTimeoutMilliseconds
	}
}

/**
 * The provider answered `416`: the `Range` asked starts past the end of the
 * resource. HTTP 502, code `http.range_not_satisfiable`. `size` is the
 * resource's length, from the `Content-Range` the 416 carries — a resume
 * whose offset equals it already has the whole file.
 */
export class HttpRangeNotSatisfiableError extends BadGatewayError {
	static readonly code = 'http.range_not_satisfiable'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	/** The resource's length in bytes, when the provider stated it. */
	readonly size?: number

	/** The provider's HTTP status — always `416`. */
	readonly status = 416

	constructor(client: string, size?: number) {
		super(
			'The external service cannot serve the requested range.',
			undefined,
			HttpRangeNotSatisfiableError.code,
		)
		this.client = client

		if (size !== undefined) {
			this.size = size
		}
	}
}

/**
 * An absolute URL the client's `absoluteUrls` guard refuses — a scheme it
 * does not take, credentials in the URL, a host off `allowHosts`, or a host
 * that is or resolves to a private address. Nothing was sent to it. HTTP 422,
 * code `http.url_not_allowed`: on a client configured for absolute URLs the
 * one that gets refused is a link someone handed in, not one our code built.
 * The URL itself is never kept — its query can carry a signature.
 */
export class HttpUrlNotAllowedError extends UnprocessableEntityError {
	static readonly code = 'http.url_not_allowed'

	/** The client's name in `HttpModule` — for the log line, not the API body. */
	readonly client: string

	constructor(client: string, cause: HttpUrlNotAllowedCause) {
		super(
			'The URL of the external resource is not allowed.',
			undefined,
			HttpUrlNotAllowedError.code,
		)
		this.client = client
		this.cause = cause
	}
}

/** Why an absolute URL was refused. */
export type HttpUrlNotAllowedCause =
	/** `user:password@` in the URL. */
	| 'credentials'
	/** The host is not on `allowHosts`. */
	| 'host'
	/** The host is, or resolves to, a private or reserved address. */
	| 'private_host'
	/** The scheme is not in `protocols`. */
	| 'protocol'
