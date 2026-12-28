import { type DynamicModule, Module, type Provider } from '@nestjs/common'
import { ModulesContainer } from '@nestjs/core'
import { ConfigService } from '@turystack/nestjs-config'
import { LoggerService } from '@turystack/nestjs-logger'

import { HttpClient } from '@/http.client.js'
import { HTTP_DEFAULTS, HTTP_REGISTRATION } from '@/http.constants.js'
import { HttpMetricsBridge } from '@/http.metrics.js'
import { resolveClient } from '@/http.options.js'
import type {
	HttpClientDefaults,
	HttpClientName,
	HttpClientOptions,
	HttpModuleOptions,
} from '@/http.types.js'
import { getHttpClientToken } from '@/inject-http-client.js'

/** Options as a plain object, or a factory that reads `ConfigService`. */
type OptionsInput<T> = T | ((config: ConfigService) => T)

/** Numbers each `forRoot`/`forFeature` call — see `HTTP_REGISTRATION`. */
let registrations = 0

@Module({})
export class HttpModule {
	/**
	 * Sets the defaults every client inherits. Optional: without it the lib's
	 * defaults apply. Global — register it once, in the app root: a second
	 * `forRoot` in the same app fails the boot.
	 *
	 * Options accept a plain object or a `(config) => options` factory that
	 * receives the `ConfigService` from `@turystack/nestjs-config` at boot
	 * (requires `ConfigModule` to be registered).
	 */
	static forRoot(options: OptionsInput<HttpModuleOptions>): DynamicModule {
		return {
			exports: [
				HTTP_DEFAULTS,
			],
			global: true,
			module: HttpModule,
			providers: [
				HttpModule._registration(),
				{
					inject: [
						ModulesContainer,
						{
							optional: true,
							token: ConfigService,
						},
					],
					provide: HTTP_DEFAULTS,
					useFactory: (
						modules: ModulesContainer,
						config?: ConfigService,
					): HttpClientDefaults => {
						HttpModule._assertRegisteredOnce(
							modules,
							HTTP_DEFAULTS,
							(count) =>
								`[HttpModule] forRoot is registered ${count} times — register it once, in the app root`,
						)

						return (
							HttpModule._resolveOptions(
								'forRoot((config) => ...)',
								options,
								config,
							).defaults ?? {}
						)
					},
				},
			],
		}
	}

	/**
	 * Registers one client, in the module of the adapter that uses it. The
	 * client is not global: only the module importing this `forFeature` can
	 * inject it, with `@InjectHttpClient(name)`.
	 *
	 * Options accept a plain object or a `(config) => options` factory, as in
	 * `forRoot`. They win over the `forRoot` defaults; a call's options win
	 * over both.
	 *
	 * The client is validated at boot: one that retries `POST`/`PATCH` without
	 * `idempotency` or `retry.unsafe`, or accepts a non-4xx status, fails the
	 * boot — as does a name registered by two `forFeature` calls in one app.
	 */
	static forFeature(
		name: HttpClientName,
		options: OptionsInput<HttpClientOptions>,
	): DynamicModule {
		const token = getHttpClientToken(name)

		return {
			exports: [
				token,
			],
			module: HttpModule,
			providers: [
				HttpModule._registration(),
				HttpMetricsBridge,
				{
					inject: [
						ModulesContainer,
						HttpMetricsBridge,
						{
							optional: true,
							token: HTTP_DEFAULTS,
						},
						{
							optional: true,
							token: ConfigService,
						},
						{
							optional: true,
							token: LoggerService,
						},
					],
					provide: token,
					useFactory: (
						modules: ModulesContainer,
						bridge: HttpMetricsBridge,
						defaults?: HttpClientDefaults,
						config?: ConfigService,
						logger?: LoggerService,
					) => {
						HttpModule._assertRegisteredOnce(
							modules,
							token,
							(count, importers) =>
								`[HttpModule] client '${name}' is registered by ${count} forFeature calls (imported in ${importers}) — register each client once, in its adapter's module`,
						)

						const client = resolveClient(
							name,
							HttpModule._resolveOptions(
								`forFeature('${name}', (config) => ...)`,
								options,
								config,
							),
							defaults,
						)

						return new HttpClient(client, {
							logger: logger ?? new LoggerService('HttpClient'),
							metrics: () => bridge.metrics,
						})
					},
				},
			],
		}
	}

	/**
	 * Fails the boot when two `HttpModule` registrations in one app provide
	 * the same token — two `forRoot`, or two `forFeature` of one name. One
	 * registration imported by two modules is a single module, not two.
	 * The importers named are only meaningful for `forFeature`: Nest binds a
	 * global module, as `forRoot` is, into every module's imports.
	 *
	 * `ModulesContainer` is one per application, so the check sees only the
	 * app being built — two test apps in one process never collide.
	 */
	private static _assertRegisteredOnce(
		modules: ModulesContainer,
		token: string | symbol,
		message: (count: number, importers: string) => string,
	): void {
		const owners = [
			...modules.values(),
		].filter((module) => {
			if (module.metatype !== HttpModule) {
				return false
			}

			const providesToken = module.providers.has(token)

			return providesToken
		})

		if (owners.length < 2) {
			return
		}

		const importers = [
			...modules.values(),
		]
			.filter((module) => owners.some((owner) => module.imports.has(owner)))
			.map((module) => module.metatype.name)

		throw new Error(message(owners.length, importers.join(', ')))
	}

	/**
	 * A provider unique to this call. Under Nest's opt-in `deep-hash` module
	 * ids, two calls would otherwise serialize alike — their options live in
	 * a closure — and merge into one module, dropping the second client.
	 */
	private static _registration(): Provider {
		registrations += 1

		return {
			provide: HTTP_REGISTRATION,
			useValue: registrations,
		}
	}

	private static _resolveOptions<T>(
		call: string,
		options: OptionsInput<T>,
		config?: ConfigService,
	): T {
		if (typeof options !== 'function') {
			return options
		}

		if (!config) {
			throw new Error(
				`[HttpModule] ${call} requires ConfigModule (@turystack/nestjs-config) to be registered`,
			)
		}

		return (options as (config: ConfigService) => T)(config)
	}
}
