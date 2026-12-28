import { Global, Injectable, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ConfigService } from '@turystack/nestjs-config'
import { LoggerService } from '@turystack/nestjs-logger'
import {
	MetricsService,
	ObservabilityModule,
} from '@turystack/nestjs-observability'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HttpClient } from '@/http.client.js'
import { HttpModule } from '@/http.module.js'
import {
	DEFAULT_RETRY_METHODS,
	DEFAULT_TIMEOUT,
	type ResolvedClientOptions,
} from '@/http.options.js'
import type { HttpDispatcher } from '@/http.types.js'
import { getHttpClientToken, InjectHttpClient } from '@/inject-http-client.js'
import { createHttpTestingModule, type HttpTestingModule } from '@/testing.js'

@Injectable()
class ViaCepAdapter {
	constructor(
		@InjectHttpClient('viacep') private readonly httpClient: HttpClient,
	) {}

	async lookup(zipCode: string): Promise<unknown> {
		const response = await this.httpClient.get(`/${zipCode}/json`)

		return response.data
	}

	get client(): HttpClient {
		return this.httpClient
	}
}

const logger = {
	error: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
}

/** Stands in for the app's global `LoggerModule`. */
@Global()
@Module({
	exports: [
		LoggerService,
	],
	providers: [
		{
			provide: LoggerService,
			useValue: logger,
		},
	],
})
class FakeLoggerModule {}

const config = {
	get: (key: string) =>
		({
			HTTP_TIMEOUT: '3000',
			VIACEP_URL: 'https://viacep.com.br/ws',
		})[key],
}

/** Stands in for the app's global `ConfigModule`. */
@Global()
@Module({
	exports: [
		ConfigService,
	],
	providers: [
		{
			provide: ConfigService,
			useValue: config,
		},
	],
})
class FakeConfigModule {}

/**
 * The adapter's module, as the backend pattern lays it out: it registers the
 * client with `forFeature` and provides the adapter that injects it.
 */
function addressModule(
	options: Parameters<typeof HttpModule.forFeature>[1] = {
		baseUrl: 'https://viacep.com.br/ws',
	},
) {
	@Module({
		exports: [
			ViaCepAdapter,
		],
		imports: [
			HttpModule.forFeature('viacep', options),
		],
		providers: [
			ViaCepAdapter,
		],
	})
	class AddressModule {}

	return AddressModule
}

/** The resolved options a client runs with. */
function optionsOf(client: HttpClient): ResolvedClientOptions {
	return (
		client as unknown as {
			_options: ResolvedClientOptions
		}
	)._options
}

let http: HttpTestingModule | undefined

afterEach(async () => {
	await http?.close()
	http = undefined
	vi.clearAllMocks()
})

describe('HttpModule', () => {
	it('injects the named client with @InjectHttpClient', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http.mock('viacep').get('/01310100/json').reply(200, {
			cep: '01310-100',
		})

		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				http.module,
			],
			providers: [
				ViaCepAdapter,
			],
		}).compile()
		const adapter = moduleRef.get(ViaCepAdapter)

		expect(adapter.client).toBeInstanceOf(HttpClient)
		expect(adapter.client.name).toBe('viacep')
		await expect(adapter.lookup('01310100')).resolves.toEqual({
			cep: '01310-100',
		})
		expect(moduleRef.get(getHttpClientToken('viacep'))).toBe(adapter.client)
		await moduleRef.close()
	})

	it('logs through the LoggerService in the container', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http.mock('viacep').get('/01310100/json').reply(200, {})

		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				http.module,
			],
			providers: [
				ViaCepAdapter,
			],
		}).compile()

		await moduleRef.get(ViaCepAdapter).lookup('01310100')

		expect(logger.info).toHaveBeenCalledWith(
			'http request',
			expect.objectContaining({
				client: 'viacep',
				method: 'GET',
				path: '/01310100/json',
				status: 200,
			}),
		)
		await moduleRef.close()
	})

	it('emits one metric per call when ObservabilityModule is registered', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http.mock('viacep').get('/01310100/json').reply(200, {})

		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				ObservabilityModule.register({
					adapter: 'local',
				}),
				http.module,
			],
			providers: [
				ViaCepAdapter,
			],
		}).compile()
		await moduleRef.init()

		const duration = vi
			.spyOn(moduleRef.get(MetricsService), 'duration')
			.mockImplementation(() => undefined)

		await moduleRef.get(ViaCepAdapter).lookup('01310100')

		expect(duration).toHaveBeenCalledTimes(1)
		expect(duration).toHaveBeenCalledWith('HttpRequest', expect.any(Number), {
			client: 'viacep',
			method: 'GET',
			status: '200',
		})
		await moduleRef.close()
	})

	it('injects a forFeature client into its adapter module', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				addressModule(),
			],
		}).compile()
		const client = moduleRef.get(ViaCepAdapter).client

		expect(client).toBeInstanceOf(HttpClient)
		expect(client.name).toBe('viacep')
		await moduleRef.close()
	})

	it('keeps a client out of a module that did not import its forFeature', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					FakeLoggerModule,
					addressModule(),
				],
				providers: [
					ViaCepAdapter,
				],
			}).compile(),
		).rejects.toThrow(
			'argument "HttpClient(viacep)" at index [0] is available in the RootTestModule module',
		)
	})

	it('fails the boot when two forFeature calls register the same name', async () => {
		@Module({
			imports: [
				HttpModule.forFeature('viacep', {
					baseUrl: 'https://viacep.com.br/ws',
				}),
			],
		})
		class ShippingModule {}

		await expect(
			Test.createTestingModule({
				imports: [
					FakeLoggerModule,
					addressModule(),
					ShippingModule,
				],
			}).compile(),
		).rejects.toThrow(
			"[HttpModule] client 'viacep' is registered by 2 forFeature calls (imported in AddressModule, ShippingModule) — register each client once, in its adapter's module",
		)
	})

	it('takes one forFeature imported by two modules as one registration', async () => {
		const feature = HttpModule.forFeature('viacep', {
			baseUrl: 'https://viacep.com.br/ws',
		})

		@Module({
			exports: [
				ViaCepAdapter,
			],
			imports: [
				feature,
			],
			providers: [
				ViaCepAdapter,
			],
		})
		class AddressModule {}

		@Module({
			imports: [
				feature,
			],
		})
		class ShippingModule {}

		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				AddressModule,
				ShippingModule,
			],
		}).compile()

		expect(moduleRef.get(ViaCepAdapter).client.name).toBe('viacep')
		await moduleRef.close()
	})

	it('registers the same name again in a second app of one process', async () => {
		const compile = () =>
			Test.createTestingModule({
				imports: [
					FakeLoggerModule,
					addressModule(),
				],
			}).compile()
		const firstRef = await compile()
		const secondRef = await compile()

		expect(secondRef.get(ViaCepAdapter).client).not.toBe(
			firstRef.get(ViaCepAdapter).client,
		)
		await firstRef.close()
		await secondRef.close()
	})

	it('applies the forRoot defaults, and a client over them', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				HttpModule.forRoot({
					defaults: {
						headers: {
							'x-app': 'root',
							'x-env': 'root',
						},
						retry: {
							attempts: 5,
						},
						timeout: 5_000,
					},
				}),
				addressModule({
					baseUrl: 'https://viacep.com.br/ws',
					headers: {
						'x-env': 'client',
					},
					timeout: 2_000,
				}),
				HttpModule.forFeature('stripe', {
					baseUrl: 'https://api.stripe.com/v1',
				}),
			],
		}).compile()

		expect(optionsOf(moduleRef.get(ViaCepAdapter).client)).toMatchObject({
			headers: {
				'x-app': 'root',
				'x-env': 'client',
			},
			retry: {
				attempts: 5,
			},
			timeout: 2_000,
		})
		expect(
			optionsOf(moduleRef.get(getHttpClientToken('stripe'))),
		).toMatchObject({
			timeout: 5_000,
		})
		await moduleRef.close()
	})

	it('applies the lib defaults without forRoot', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				addressModule(),
			],
		}).compile()
		const options = optionsOf(moduleRef.get(ViaCepAdapter).client)

		expect(options.timeout).toBe(DEFAULT_TIMEOUT)
		expect(options.headers).toEqual({})
		expect(options.retry).toEqual({
			methods: DEFAULT_RETRY_METHODS,
		})
		await moduleRef.close()
	})

	it('resolves forRoot and forFeature options from ConfigService', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				FakeConfigModule,
				HttpModule.forRoot((config) => ({
					defaults: {
						timeout: Number(config.get('HTTP_TIMEOUT')),
					},
				})),
				addressModule((config) => ({
					baseUrl: config.get('VIACEP_URL') as string,
				})),
			],
		}).compile()

		expect(optionsOf(moduleRef.get(ViaCepAdapter).client)).toMatchObject({
			baseUrl: 'https://viacep.com.br/ws',
			timeout: 3_000,
		})
		await moduleRef.close()
	})

	it('fails the boot when a forFeature factory has no ConfigModule', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					addressModule(() => ({
						baseUrl: 'https://viacep.com.br/ws',
					})),
				],
			}).compile(),
		).rejects.toThrow(
			"[HttpModule] forFeature('viacep', (config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered",
		)
	})

	it('fails the boot when a forRoot factory has no ConfigModule', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					HttpModule.forRoot(() => ({})),
					addressModule(),
				],
			}).compile(),
		).rejects.toThrow(
			'[HttpModule] forRoot((config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered',
		)
	})

	it('fails the boot when a client retries POST without idempotency', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					addressModule({
						baseUrl: 'https://viacep.com.br/ws',
						retry: {
							methods: [
								'POST',
							],
						},
					}),
				],
			}).compile(),
		).rejects.toThrow("client 'viacep' retries POST without idempotency")
	})

	it('fails the boot when a client accepts a status outside 4xx', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					addressModule({
						accept: [
							503,
						],
						baseUrl: 'https://viacep.com.br/ws',
					}),
				],
			}).compile(),
		).rejects.toThrow("client 'viacep' has accept: [503]")
	})

	it('falls back to its own LoggerService when the app registered none', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http.mock('viacep').get('/01310100/json').reply(200, {})

		const info = vi
			.spyOn(LoggerService.prototype, 'info')
			.mockImplementation(() => undefined)
		const moduleRef = await Test.createTestingModule({
			imports: [
				addressModule({
					baseUrl: 'https://viacep.com.br/ws',
					dispatcher: http.agent as unknown as HttpDispatcher,
				}),
			],
		}).compile()

		try {
			await moduleRef.get(ViaCepAdapter).lookup('01310100')

			expect(info).toHaveBeenCalledWith(
				'http request',
				expect.objectContaining({
					client: 'viacep',
					status: 200,
				}),
			)
		} finally {
			info.mockRestore()
			await moduleRef.close()
		}
	})

	it('fails the boot when two forRoot are registered in one app', async () => {
		@Module({
			imports: [
				HttpModule.forRoot({
					defaults: {
						timeout: 1_000,
					},
				}),
			],
		})
		class BillingModule {}

		await expect(
			Test.createTestingModule({
				imports: [
					HttpModule.forRoot({
						defaults: {
							timeout: 2_000,
						},
					}),
					BillingModule,
				],
			}).compile(),
		).rejects.toThrow(
			'[HttpModule] forRoot is registered 2 times — register it once, in the app root',
		)
	})

	it('takes one forRoot imported by two modules as one registration', async () => {
		const root = HttpModule.forRoot({
			defaults: {
				timeout: 1_000,
			},
		})

		@Module({
			imports: [
				root,
			],
		})
		class BillingModule {}

		const moduleRef = await Test.createTestingModule({
			imports: [
				root,
				BillingModule,
				addressModule(),
			],
		}).compile()

		expect(optionsOf(moduleRef.get(ViaCepAdapter).client).timeout).toBe(1_000)
		await moduleRef.close()
	})

	it('fails the boot on duplicates under deep-hash module ids too', async () => {
		@Module({
			imports: [
				HttpModule.forFeature('viacep', {
					baseUrl: 'https://two.test',
				}),
			],
		})
		class ShippingModule {}

		@Module({
			imports: [
				HttpModule.forRoot({}),
			],
		})
		class BillingModule {}

		await expect(
			Test.createTestingModule(
				{
					imports: [
						addressModule(),
						ShippingModule,
					],
				},
				{
					moduleIdGeneratorAlgorithm: 'deep-hash',
				},
			).compile(),
		).rejects.toThrow(
			"[HttpModule] client 'viacep' is registered by 2 forFeature calls",
		)
		await expect(
			Test.createTestingModule(
				{
					imports: [
						HttpModule.forRoot({}),
						BillingModule,
					],
				},
				{
					moduleIdGeneratorAlgorithm: 'deep-hash',
				},
			).compile(),
		).rejects.toThrow('[HttpModule] forRoot is registered 2 times')
	})

	it('takes one forFeature imported twice as one under deep-hash', async () => {
		const feature = HttpModule.forFeature('viacep', {
			baseUrl: 'https://viacep.com.br/ws',
		})

		@Module({
			exports: [
				ViaCepAdapter,
			],
			imports: [
				feature,
			],
			providers: [
				ViaCepAdapter,
			],
		})
		class AddressModule {}

		@Module({
			imports: [
				feature,
			],
		})
		class ShippingModule {}

		const moduleRef = await Test.createTestingModule(
			{
				imports: [
					AddressModule,
					ShippingModule,
				],
			},
			{
				moduleIdGeneratorAlgorithm: 'deep-hash',
			},
		).compile()

		expect(moduleRef.get(ViaCepAdapter).client.name).toBe('viacep')
		await moduleRef.close()
	})

	it('reaches an adapter inside its own module with overrideProvider', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http.mock('viacep').get('/01310100/json').reply(200, {
			cep: '01310-100',
		})

		const moduleRef = await Test.createTestingModule({
			imports: [
				FakeLoggerModule,
				addressModule(),
			],
		})
			.overrideProvider(getHttpClientToken('viacep'))
			.useValue(http.client('viacep'))
			.compile()
		const adapter = moduleRef.get(ViaCepAdapter)

		expect(adapter.client).toBe(http.client('viacep'))
		await expect(adapter.lookup('01310100')).resolves.toEqual({
			cep: '01310-100',
		})
		expect(http.agent.pendingInterceptors()).toHaveLength(0)
		await moduleRef.close()
	})

	it('makes forRoot global and a forFeature client local to its module', () => {
		const root = HttpModule.forRoot({})
		const feature = HttpModule.forFeature('viacep', {
			baseUrl: 'https://viacep.com.br/ws',
		})

		expect(root.global).toBe(true)
		expect(feature.global).toBeUndefined()
		expect(feature.exports).toEqual([
			getHttpClientToken('viacep'),
		])
	})

	it('gives the same client name in two module instances two circuits', async () => {
		const first = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://one.test',
				circuitBreaker: {
					failureThreshold: 1,
				},
				retry: false,
			},
		})
		const second = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://two.test',
				retry: false,
			},
		})
		const compile = (module: HttpTestingModule['module']) =>
			Test.createTestingModule({
				imports: [
					FakeLoggerModule,
					module,
				],
				providers: [
					ViaCepAdapter,
				],
			}).compile()
		const firstRef = await compile(first.module)
		const secondRef = await compile(second.module)

		try {
			first.mock('viacep').get('/x/json').reply(500, '')
			second.mock('viacep').get('/x/json').reply(200, {
				cep: 'x',
			})

			await expect(
				firstRef.get(ViaCepAdapter).lookup('x'),
			).rejects.toMatchObject({
				code: 'http.status',
				message: 'The external service answered with an error.',
			})
			expect(firstRef.get(ViaCepAdapter).client.circuitState()).toBe('open')

			await expect(secondRef.get(ViaCepAdapter).lookup('x')).resolves.toEqual({
				cep: 'x',
			})
			expect(secondRef.get(ViaCepAdapter).client.circuitState()).toBe('closed')
		} finally {
			await firstRef.close()
			await secondRef.close()
			await first.close()
			await second.close()
		}
	})
})
