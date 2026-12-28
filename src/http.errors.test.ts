import {
	AppError,
	BadGatewayError,
	GatewayTimeoutError,
	InternalServerError,
	ServiceUnavailableError,
	UnprocessableEntityError,
} from '@turystack/exceptions'
import { describe, expect, it } from 'vitest'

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

const cases = [
	{
		Category: GatewayTimeoutError,
		code: 'http.timeout',
		error: new HttpTimeoutError('viacep', 3000),
		message: 'The external service did not answer in time.',
		statusCode: 504,
	},
	{
		Category: ServiceUnavailableError,
		code: 'http.circuit_open',
		error: new HttpCircuitOpenError('viacep', 1000),
		message: 'The external service is temporarily unavailable.',
		statusCode: 503,
	},
	{
		Category: BadGatewayError,
		code: 'http.status',
		error: new HttpStatusError('viacep', 500),
		message: 'The external service answered with an error.',
		statusCode: 502,
	},
	{
		Category: BadGatewayError,
		code: 'http.invalid_response',
		error: new HttpInvalidResponseError('viacep'),
		message: 'The external service sent an unexpected response.',
		statusCode: 502,
	},
	{
		Category: BadGatewayError,
		code: 'http.unreachable',
		error: new HttpUnreachableError('viacep', 'ECONNREFUSED'),
		message: 'The external service could not be reached.',
		statusCode: 502,
	},
	{
		Category: InternalServerError,
		code: 'http.invalid_request',
		error: new HttpInvalidRequestError('viacep', 'stream_body'),
		message: 'The request to the external service could not be sent.',
		statusCode: 500,
	},
	{
		Category: GatewayTimeoutError,
		code: 'http.idle_timeout',
		error: new HttpIdleTimeoutError('viacep', 30_000),
		message: 'The external service stopped sending data.',
		statusCode: 504,
	},
	{
		Category: BadGatewayError,
		code: 'http.range_not_satisfiable',
		error: new HttpRangeNotSatisfiableError('viacep', 11),
		message: 'The external service cannot serve the requested range.',
		statusCode: 502,
	},
	{
		Category: UnprocessableEntityError,
		code: 'http.url_not_allowed',
		error: new HttpUrlNotAllowedError('viacep', 'private_host'),
		message: 'The URL of the external resource is not allowed.',
		statusCode: 422,
	},
]

describe('http errors', () => {
	it.each(cases)(
		'$code carries its code, a human message and its category status',
		({ Category, code, error, message, statusCode }) => {
			expect(error).toBeInstanceOf(AppError)
			expect(error).toBeInstanceOf(Category)
			expect(error.code).toBe(code)
			expect(error.message).toBe(message)
			expect(error.statusCode).toBe(statusCode)
			expect(error.metadata).toBeUndefined()
			expect(error.client).toBe('viacep')
			expect(
				(
					error.constructor as unknown as {
						code: string
					}
				).code,
			).toBe(code)
		},
	)

	it('carries the detail it was given, for the log line', () => {
		expect(new HttpCircuitOpenError('viacep', 0)).toHaveProperty(
			'retryAfterMilliseconds',
			0,
		)
		expect(new HttpUnreachableError('viacep', 'ENOTFOUND').cause).toBe(
			'ENOTFOUND',
		)
		expect(new HttpRangeNotSatisfiableError('viacep', 0).size).toBe(0)
	})

	it('leaves a detail nobody knew undefined', () => {
		expect(
			new HttpCircuitOpenError('viacep').retryAfterMilliseconds,
		).toBeUndefined()
		expect(new HttpUnreachableError('viacep').cause).toBeUndefined()
		expect(new HttpRangeNotSatisfiableError('viacep').size).toBeUndefined()
	})

	it('names every code under the http module', () => {
		expect(cases.map(({ code }) => code)).toEqual([
			'http.timeout',
			'http.circuit_open',
			'http.status',
			'http.invalid_response',
			'http.unreachable',
			'http.invalid_request',
			'http.idle_timeout',
			'http.range_not_satisfiable',
			'http.url_not_allowed',
		])
	})
})
