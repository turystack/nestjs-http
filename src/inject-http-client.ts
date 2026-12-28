import { Inject } from '@nestjs/common'

import type { HttpClientName } from '@/http.types.js'

/**
 * The DI token behind `@InjectHttpClient(name)`.
 *
 * Exported for tests. A class under test provided in the testing module
 * itself gets a fake with `{ provide: getHttpClientToken('viacep'), useValue:
 * fake }`. An adapter inside its own module (which registers `forFeature`)
 * is reached with `.overrideProvider(getHttpClientToken('viacep'))
 * .useValue(http.client('viacep'))`.
 */
export function getHttpClientToken(name: string): string {
	return `HttpClient(${name})`
}

/**
 * Injects the client `HttpModule.forFeature(name, …)` registered.
 *
 * The token is provided only to the module that imports that `forFeature` —
 * the adapter's module — unless that module re-exports it. Importing
 * `forFeature` only under a domain's `src/adapters/**` is a convention, not
 * enforced by DI; a use-case depends on the domain's port (`src/ports/`).
 *
 * @example
 * ```ts
 * constructor(
 *   @InjectHttpClient('viacep') private readonly http: HttpClient,
 * ) {}
 * ```
 */
export function InjectHttpClient(
	name: HttpClientName,
): PropertyDecorator & ParameterDecorator {
	return Inject(getHttpClientToken(name))
}
