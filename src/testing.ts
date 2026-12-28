import { type DynamicModule, Module } from '@nestjs/common'
import { MockAgent, type MockPool } from 'undici'

import { HttpClient } from '@/http.client.js'
import { HttpModule } from '@/http.module.js'
import { resolveClient } from '@/http.options.js'
import type {
	HttpAbsoluteUrlOptions,
	HttpClientDefaults,
	HttpClientOptions,
	HttpDispatcher,
	HttpLogger,
} from '@/http.types.js'
import { isAbsoluteUrl } from '@/http.url.js'

/** undici's interceptor: chain `.reply(...)`, `.replyWithError(...)`, `.times(n)`. */
export type MockInterceptor = ReturnType<MockPool['intercept']>

/**
 * Interceptors for one client. A path is relative to the client's `baseUrl`;
 * an absolute URL (`'https://bucket.test/key?X-Amz-Signature=…'`) is
 * intercepted on its own origin, query included.
 */
export type HttpClientMock = {
	delete(path: string): MockInterceptor
	get(path: string): MockInterceptor
	head(path: string): MockInterceptor
	patch(path: string, body?: string): MockInterceptor
	post(path: string, body?: string): MockInterceptor
	put(path: string, body?: string): MockInterceptor
}

/** What {@link createHttpTestingModule} returns. */
export type HttpTestingModule = {
	/** The undici `MockAgent` every client dispatches through. */
	agent: MockAgent
	/** A client outside Nest, logging to `options.logger` (silent by default). */
	client(name: string): HttpClient
	/** Closes the agent. */
	close(): Promise<void>
	/** Intercepts a client's requests. */
	mock(name: string): HttpClientMock
	/**
	 * `forRoot` plus one `forFeature` per client, wired to the agent and
	 * re-exported — import it in `Test.createTestingModule` when the test
	 * provides the adapter class itself. Not next to an adapter module or an
	 * app `forRoot` (a duplicate fails the boot): a test of the adapter module
	 * uses `.overrideProvider(getHttpClientToken(name)).useValue(client(name))`.
	 */
	module: DynamicModule
}

/** Hosts the testing `forRoot` and `forFeature` modules, re-exporting them. */
@Module({})
class HttpTestingHostModule {}

/**
 * Where every hostname resolves in tests: 198.51.100.1 (TEST-NET-2), a public
 * address, so the private-host check passes without real DNS. A literal
 * private IP or `localhost` is still refused; a test of the resolution itself
 * sets `absoluteUrls.lookup`.
 */
export const TEST_HOST_ADDRESS = '198.51.100.1'

const testLookup: NonNullable<HttpAbsoluteUrlOptions['lookup']> = async () => [
	TEST_HOST_ADDRESS,
]

const silent: HttpLogger = {
	error: () => undefined,
	info: () => undefined,
	warn: () => undefined,
}

/**
 * Clients wired to an undici `MockAgent` with real network disabled — for the
 * tests of an adapter.
 *
 * Retries wait `0` milliseconds unless `defaults.retry` says otherwise, so a retry test
 * does not sleep — a `Retry-After` the mock sends is still honoured. Each
 * client owns its circuit, so every testing module starts from closed. A
 * client with `absoluteUrls` resolves every hostname to
 * {@link TEST_HOST_ADDRESS} unless it sets its own `lookup`.
 *
 * @example
 * ```ts
 * const http = createHttpTestingModule({ viacep: { baseUrl: 'https://viacep.com.br/ws' } })
 * http.mock('viacep').get('/01310100/json').reply(200, { cep: '01310-100' })
 * ```
 */
export function createHttpTestingModule(
	clients: Record<string, HttpClientOptions>,
	options: {
		defaults?: HttpClientDefaults
		logger?: HttpLogger
	} = {},
): HttpTestingModule {
	const agent = new MockAgent()

	agent.disableNetConnect()

	const dispatcher = agent as unknown as HttpDispatcher
	const retry = options.defaults?.retry
	const defaults: HttpClientDefaults = {
		...options.defaults,
		retry:
			retry === false
				? false
				: {
						baseDelay: 0,
						...retry,
					},
	}
	const wired = Object.entries(clients).map(
		([name, client]): [
			string,
			HttpClientOptions,
		] => [
			name,
			{
				...client,
				...(client.absoluteUrls && {
					absoluteUrls: {
						lookup: testLookup,
						...client.absoluteUrls,
					},
				}),
				dispatcher,
			},
		],
	)
	const resolved = new Map(
		wired.map(([name, client]) => [
			name,
			resolveClient(name, client, defaults),
		]),
	)
	const features = wired.map(([name, client]) =>
		HttpModule.forFeature(name, client),
	)
	const standalone = new Map<string, HttpClient>()

	const configOf = (name: string) => {
		const config = resolved.get(name)

		if (!config) {
			throw new Error(
				`[createHttpTestingModule] no client '${name}' — configured clients: ${[
					...resolved.keys(),
				].join(', ')}`,
			)
		}

		return config
	}

	return {
		agent,
		client(name) {
			const existing = standalone.get(name)

			if (existing) {
				return existing
			}

			const created = new HttpClient(configOf(name), {
				logger: options.logger ?? silent,
			})

			standalone.set(name, created)

			return created
		},
		async close() {
			await agent.close()
		},
		mock(name) {
			const baseUrl = configOf(name).baseUrl
			// Where a path goes: an absolute URL to its own origin, anything else
			// under the client's baseUrl.
			const locate = (path: string) => {
				const isAbsolute = isAbsoluteUrl(path)

				if (isAbsolute) {
					const url = new URL(path)

					return {
						origin: url.origin,
						path: `${url.pathname}${url.search}`,
					}
				}

				if (baseUrl === undefined) {
					throw new Error(
						`[createHttpTestingModule] client '${name}' has no baseUrl — mock it with an absolute URL`,
					)
				}

				const url = new URL(baseUrl)
				const isRooted = path.startsWith('/')
				const relativePath = isRooted ? path : `/${path}`

				return {
					origin: url.origin,
					path: `${url.pathname.replace(/\/+$/, '')}${relativePath}`,
				}
			}
			const intercept =
				(method: string) =>
				(path: string, body?: string): MockInterceptor => {
					const target = locate(path)

					return agent.get(target.origin).intercept({
						...(body !== undefined && {
							body,
						}),
						method,
						path: target.path,
					})
				}

			return {
				delete: intercept('DELETE'),
				get: intercept('GET'),
				head: intercept('HEAD'),
				patch: intercept('PATCH'),
				post: intercept('POST'),
				put: intercept('PUT'),
			}
		},
		module: {
			exports: features,
			imports: [
				HttpModule.forRoot({
					defaults,
				}),
				...features,
			],
			module: HttpTestingHostModule,
		},
	}
}
