/** DI token for the defaults `HttpModule.forRoot` sets for every client. */
export const HTTP_DEFAULTS = Symbol('HTTP_DEFAULTS')

/**
 * DI token holding a number unique to each `forRoot`/`forFeature` call, so
 * Nest's `deep-hash` module ids never merge two calls into one module.
 */
export const HTTP_REGISTRATION = Symbol('HTTP_REGISTRATION')
