<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-http</h1>
  <p>Named HTTP clients for NestJS on native <code>fetch</code>, with retry, timeout and circuit breaker built in.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-http"><img src="https://img.shields.io/npm/v/@turystack/nestjs-http" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-http/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-http/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-http/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-http/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-http/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-http/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-http/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-http/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-http">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-http">npm</a> ·
    <a href="https://github.com/turystack/nestjs-http/issues">Issues</a>
  </p>
</div>

## What it solves

Named HTTP clients on native fetch with built-in retry, timeout, circuit breaker, logging and metrics.

- **One client per provider**, registered by name and injected where it is used.
- **Failures handled in one place:** timeout, retry with backoff and circuit breaker are options, not code.
- **Checked responses:** pass a Zod schema, and `data` has its type.
- **A log line per call**, and a metric when `@turystack/nestjs-observability` is installed.

## Installation

```bash
pnpm add @turystack/nestjs-http
```

### Peer dependencies

The host application provides these:

```bash
pnpm add @nestjs/common @nestjs/core @turystack/exceptions @turystack/nestjs-config @turystack/nestjs-logger @turystack/nestjs-resilience reflect-metadata
```

Optional: `@turystack/nestjs-observability` (one metric per call) and `undici` (only for `@turystack/nestjs-http/testing`).

## Example

```ts
import { Injectable, Module } from '@nestjs/common'
import { HttpClient, HttpModule, InjectHttpClient } from '@turystack/nestjs-http'
import { z } from 'zod'

const addressSchema = z.object({ localidade: z.string(), uf: z.string() })

@Injectable()
export class AddressAdapter {
  constructor(@InjectHttpClient('viacep') private readonly http: HttpClient) {}

  async lookup(postalCode: string) {
    const { data } = await this.http.get(`/${postalCode}/json`, {
      schema: addressSchema,
    })

    return data // { localidade: string; uf: string }
  }
}

@Module({
  imports: [
    HttpModule.forRoot({ defaults: { retry: { attempts: 3 }, timeout: 5_000 } }),
    HttpModule.forFeature('viacep', { baseUrl: 'https://viacep.com.br/ws' }),
  ],
  providers: [AddressAdapter],
})
export class AddressModule {}
```

The app also registers `ConfigModule` and `LoggerModule`, the peers this library reads.

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/nestjs-http**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/nestjs-http/blob/main/LICENSE) © Turystack
