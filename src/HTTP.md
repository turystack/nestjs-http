# HTTP

Named HTTP clients on native `fetch` (undici). Retry, timeout and circuit breaker run on every call, built from the functional cores of `@turystack/nestjs-resilience`. Every call writes one log line through `LoggerService` and emits one metric — a `stream` whose headers arrived adds a second line and metric when its body ends — and fails only with coded errors from `@turystack/exceptions`.

## Setup

Each adapter module registers its own client with `HttpModule.forFeature(name, options)` — `domains/<domain>/src/adapters/<name>/<name>.module.ts`, in the domain that owns the adapter's port (backend pattern, ADP-4, ADP-L1). The client is not global: only the module importing that `forFeature` can inject it, so other modules cannot reach the adapter's client. DI does not stop a module outside the domain's `src/adapters/` from importing `forFeature` itself, nor a module that re-exports it from handing the client on — keep `forFeature` under a domain's `src/adapters/**` (a gate candidate). A use-case depends on the domain's port (`src/ports/`), never on the adapter. The credential is not read from `ConfigService` there: the adapter receives it in the options its domain's module hands it, and sends it per call (`headers`).

```ts
import { HttpModule } from '@turystack/nestjs-http'

// domains/billing/src/adapters/payment-gateway/payment-gateway.module.ts
@Module({
  imports: [
    HttpModule.forFeature('stripe', {
      baseUrl: 'https://api.stripe.com/v1',
      timeout: 10_000,
      idempotency: { header: 'Idempotency-Key', auto: true },
      retry: { methods: ['GET', 'POST'] },
    }),
  ],
  providers: [{ provide: PAYMENT_GATEWAY_PORT, useClass: StripePaymentGatewayAdapter }],
  exports: [PAYMENT_GATEWAY_PORT],
})
export class PaymentGatewayModule {}

// the adapter sends the key its options carry
await this.httpClient.post('/refunds', { body, headers: { authorization: `Bearer ${this.paymentGatewayOptions.stripe.secretKey}` } })

// domains/address/src/adapters/zip-code/zip-code.module.ts
HttpModule.forFeature('viacep', { baseUrl: 'https://viacep.com.br/ws' })

// a provider that takes no idempotency key
HttpModule.forFeature('carrier_api', {
  baseUrl: 'https://carrier.example.com',
  retry: { methods: ['GET', 'POST'], unsafe: true },
})
```

`HttpModule.forRoot` is optional: register it once in the app root only to change the defaults every client inherits. Without it the lib defaults apply (10 s timeout, retry on the idempotent methods, circuit on). A second `forRoot` in the same app fails the boot; one `forRoot` imported by two modules is one registration.

```ts
// app.module.ts
HttpModule.forRoot({
  defaults: {
    timeout: 5_000,
    retry: { attempts: 3, backoff: 'exponential' },
    circuitBreaker: { failureThreshold: 5, resetTimeout: 30_000 },
  },
})
```

Both take a plain options object or a `(config) => options` factory, which injects the `ConfigService` from `@turystack/nestjs-config` at boot — without `ConfigModule` the factory fails the boot. The factory is for an app's own module (`forRoot` at the root); an adapter in a domain takes its values from the options its domain's module received, never from the app's config. Every client is checked at boot: a `baseUrl` that is not absolute, or that carries credentials (`https://user:pw@…`), fails it (credentials go in `headers`), as does one name registered by two `forFeature` calls in the same app. A client needs a `baseUrl`, `absoluteUrls` ([Absolute URLs](#absolute-urls)), or both.

```ts
@Injectable()
export class ViaCepAdapter implements ZipCodePort {
  constructor(@InjectHttpClient('viacep') private readonly http: HttpClient) {}

  async lookup(zip_code: string): Promise<Address> {
    const res = await this.http.get(`/${zip_code}/json`, { schema: viaCepResponseSchema })
    return toAddress(res.data)
  }
}

await this.http.post('/payment_intents', { body, idempotencyKey: payment.payment_id, schema })
await this.http.post('/refunds', { body, retry: false })
```

**Inject the client; never `new HttpClient(...)` per call.** The circuit lives in the client instance: a client built per call starts closed every time, so the breaker never opens and a provider that is down keeps taking every request. Inject it with `@InjectHttpClient(name)` (or `http.client(name)` in tests) and keep it.

## Signatures

```ts
HttpModule.forRoot(options: HttpModuleOptions | ((config: ConfigService) => HttpModuleOptions)): DynamicModule
HttpModule.forFeature(name: HttpClientName, options: HttpClientOptions | ((config: ConfigService) => HttpClientOptions)): DynamicModule
InjectHttpClient(name: HttpClientName): PropertyDecorator & ParameterDecorator

class HttpClient {
  readonly name: string
  get | post | put | patch | delete<T>(path: string, options?: HttpRequestOptions<T>): Promise<HttpResponse<T>>
  head(path: string, options?: HttpRequestOptions<undefined>): Promise<HttpResponse<undefined>>
  request<T>(method: HttpMethod, path: string, options?: HttpRequestOptions<T>): Promise<HttpResponse<T>>
  stream(path: string, options?: HttpStreamOptions): Promise<HttpStreamResponse>
  circuitState(origin?: string): CircuitState | undefined // undefined when circuitBreaker is false
}
// `path` is a path under `baseUrl`, or an absolute URL on a client with `absoluteUrls`.

type HttpStreamOptions = {
  headers?: Record<string, string>   // range: 'bytes=1048576-'
  idleTimeout?: number               // milliseconds of silence between chunks (> 0); overrides streamIdleTimeout
  query?: HttpQuery
  retry?: HttpCallRetryOptions | false
  route?: string
  signal?: AbortSignal               // also cancels the body while it is read
  timeout?: number                   // budget of one attempt until the headers
}

type HttpStreamResponse = {
  body: ReadableStream<Uint8Array>   // read it to the end or cancel() it
  headers: Headers
  status: number                     // 206 for a range honoured, 200 for the whole body
}

type HttpRequestOptions<T> = {
  accept?: readonly number[]         // 4xx returned as a response, not thrown
  body?: unknown                     // plain object or array → JSON
  headers?: Record<string, string>
  idempotencyKey?: string
  query?: Record<string, boolean | number | string | null | undefined> // null/undefined dropped
  retry?: HttpCallRetryOptions | false
  route?: string                     // '/v1/customers/:id' — logged instead of the path
  schema?: HttpResponseSchema<T>     // anything with safeParse — a Zod schema fits
  signal?: AbortSignal
  timeout?: number
}

// per client, beside baseUrl, headers, idempotency…
accept?: readonly number[]                     // a call's accept replaces it
logPath?: boolean | ((path: string) => string) // default true
absoluteUrls?: HttpAbsoluteUrlOptions          // see Absolute URLs
streamIdleTimeout?: number                     // default 30_000, > 0 (checked at boot); also in forRoot defaults

type HttpAbsoluteUrlOptions = {
  protocols?: readonly ('http' | 'https')[]    // default ['https']
  blockPrivateHosts?: boolean                  // default true
  allowHosts?: readonly string[]               // 'files.carrier.com', '*.s3.amazonaws.com' — no port, path or scheme
  lookup?: (hostname: string) => Promise<readonly string[]> // default dns.lookup, all addresses
}
```

## Expected error statuses (`accept`)

Some providers answer a business outcome with an error status: Stripe declines a card with a `402`. List it in `accept` and it comes back as a response — `{ status, headers, data }`, the body parsed and validated by `schema` like a 2xx — instead of an `HttpStatusError`. Type both outcomes with a union schema:

```ts
const intentSchema = z.union([
  z.object({ id: z.string(), status: z.literal('succeeded') }),
  z.object({ error: z.object({ code: z.literal('card_declined'), decline_code: z.string() }) }),
])

const res = await this.http.post('/payment_intents', { body, accept: [402], schema: intentSchema })
if (res.status === 402) return declined(res.data)
```

- An accepted status is an answer: never retried, never counted toward the circuit. The log line is `info` and records only `status`; the body stays out, because it can hold a credential (an OAuth token answer, a presigned link).
- Only 400–499. A 2xx, 3xx or 5xx (or a non-integer) in a client's `accept` fails the boot; in a call's, the call fails with `http.invalid_request` (`cause: 'invalid_accept'`).
- A client's `accept` (in `forFeature`) applies to every call of that client; a call's `accept` replaces it (`accept: []` turns it off for that call).

## Precedence

`forRoot` defaults (or the lib's) → `forFeature` options → call options; the most specific wins. Sections (`retry`, `circuitBreaker`, `headers`) merge key by key; `false` at a level turns the feature off. Header names are case-insensitive. The method list (`retry.methods`, `unsafe`) is client policy and cannot be changed per call.

## Retry safety

- `retry.methods` defaults to `GET`, `HEAD`, `PUT`, `DELETE` (idempotent, RFC 9110).
- `idempotency: { header, auto }`: `auto: true` generates one key per call and sends the same key on every attempt of that call. A call's `idempotencyKey` overrides it.
- `POST`/`PATCH` in `methods` without `idempotency` fails the boot, unless `retry.unsafe: true`.
- A `POST`/`PATCH` on a client with `idempotency` but no `auto` is retried only when the call passes `idempotencyKey`.
- Retried: 5xx, 408, 429, timeouts, network errors. Never: other 4xx, schema failures, a caller abort, a request fetch refuses to send (`http.invalid_request`), a URL the guard refuses (`http.url_not_allowed`).
- `stream` is retried only until the headers arrive; a body already handed over is never retried — the caller resumes with a `Range`.
- `Retry-After` on a 429 or 503 (seconds or HTTP-date) sets the wait before the next attempt, in place of the backoff. A wait over `maxDelay` is not retried: the error surfaces at once.
- A caller's `signal` also cancels the wait between attempts. It holds one listener per attempt, removed when the attempt settles, so a long-lived signal (a worker's shutdown signal) can be passed to every call.
- Every wait is held at 2^31-1 milliseconds (~24.8 days), the most `setTimeout` honours: a huge `Retry-After` under `maxDelay: Infinity` waits, it does not fire at once.
- Stream bodies are refused with `http.invalid_request` (`cause: 'stream_body'`): the first attempt would consume them. Pass a `Blob` or a buffer.
- An `idempotencyKey` on a client with no `idempotency.header` is refused with `http.invalid_request` (`cause: 'idempotency_header_missing'`): the key would be dropped silently.

## Streaming a body (`stream`)

`stream` GETs a body without reading it: it resolves when the headers arrive, with the body as a `ReadableStream<Uint8Array>`. It is the read side of a large file — a presigned S3 GET, a carrier's export — piped to its destination chunk by chunk, never held in memory.

```ts
const res = await this.http.stream(signedUrl, { headers: { range: `bytes=${offset}-` } })
if (res.status === 200 && offset > 0) offset = 0 // the provider ignored the range: the whole body follows
await res.body.pipeTo(destination)
```

- **Bytes as stored.** `stream` sends `accept-encoding: identity` unless the call or client sets one: a `Range` counts stored bytes, and an object stored gzipped must come back as stored — decoded, the offsets would not match and a resumed range would fail to decode. `bytes` in the log line are those bytes.
- **Success** is any 2xx: `206` for a range honoured, `200` for the whole body. The client's `accept` does not apply: a 4xx body is not worth streaming.
- **416** fails with `http.range_not_satisfiable`, never retried. `size` carries the resource's length from the 416's `Content-Range` (`bytes */<size>`): a resume whose offset equals it already has the whole file. Any call gets this error on a 416 it does not `accept`, not only `stream`.
- **Until the headers**, a stream is a call like any other: `timeout` is the budget of each attempt, the client's retry policy for `GET` applies (5xx, 408, 429, timeouts, network errors), and the circuit counts the failures.
- **After the headers**, nothing is retried and nothing counts toward the circuit: the body is the caller's. There is no budget for the whole body — a GB takes as long as it takes — but a silence longer than `idleTimeout` (call) or `streamIdleTimeout` (client, `forRoot` defaults; 30 s) between two chunks closes the connection and fails the body with `http.idle_timeout`. A connection that breaks mid-body fails it with `http.unreachable` and the transport `cause`. Either way the bytes already read stand: resume with a `Range` from the next offset.
- The idle timer runs only while the reader waits on the provider. The body is pulled on demand, so a reader busy elsewhere — uploading the previous part — never trips it.
- The caller's `signal` cancels the body too; the next read fails with the signal's reason, as is. The `http stream` line is written when the signal fires, read or not.
- A body-less answer (`204`) ends at once: its line is written before the caller looks at it.
- **Read the body to the end or `cancel()` it.** An abandoned body holds its connection, and never writes its `http stream` line.
- `idleTimeout` must be positive: `0` would fail every body not already buffered. A call's `idleTimeout` that is not fails with `http.invalid_request` (`cause: 'invalid_idle_timeout'`); a client's fails the boot.

## Absolute URLs

A client works on paths under its `baseUrl`. A presigned URL is absolute, and its host varies — the bucket's endpoint, a third party's link. A client takes absolute URLs only when its `forFeature` says so with `absoluteUrls`; every verb and `stream` then accept one. On any other client an absolute URL fails with `http.invalid_request` (`cause: 'absolute_url'`), and nothing is sent.

```ts
// domains/<domain>/src/adapters/<name>/<name>.module.ts
HttpModule.forFeature('signed_urls', {
  absoluteUrls: { protocols: ['https'] },     // private hosts blocked by default
  retry: { methods: ['GET', 'PUT'] },
})

// a provider whose host is known
HttpModule.forFeature('s3', { absoluteUrls: { allowHosts: ['*.s3.amazonaws.com'] } })

// a local MinIO in development
HttpModule.forFeature('minio', { absoluteUrls: { protocols: ['http'], blockPrivateHosts: false } })
```

A URL is refused with `http.url_not_allowed` (422), before anything is sent, when:

| `cause` | The URL |
|---|---|
| `protocol` | uses a scheme off `protocols` (default `https` only). |
| `credentials` | carries `user:password@`. |
| `host` | names a host off `allowHosts` — an exact name, or `*.example.com` for its subdomains (not the apex). Entries are compared as `URL` spells hosts (lower-case, an IDN in punycode); an entry with a port, path or scheme fails the boot. Ports are not restricted. |
| `private_host` | names or resolves to a loopback, private, link-local, CGNAT, multicast or reserved address, or `localhost`. |

The private-host check (`blockPrivateHosts`, on by default) reads a literal IP as the URL parser normalises it — `0x7f.1` and `2130706433` are `127.0.0.1` — and resolves a name with `lookup` (default `dns.lookup`, every address) before each attempt and each redirect hop. One private address among the answers is enough to refuse: fetch may connect to any of them. A name that does not resolve fails with `http.unreachable` (`cause: 'ENOTFOUND'`), retried like any network error. Refused: `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16` (the cloud metadata endpoint), `172.16/12`, `192.0.0/24`, `192.168/16`, `198.18/15`, `224/4`, `240/4`; `::/96`, `::ffff:0:0:0/96` (IPv4-translated), `100::/64`, `fc00::/7` (`fd00:ec2::254`), `fec0::/10`, `fe80::/10`, `ff00::/8`, Teredo (`2001::/32`), 6to4 (`2002::/16`) and local-use NAT64; an IPv4-mapped (`::ffff:a.b.c.d`) or well-known NAT64 (`64:ff9b::/96`) address by the IPv4 it carries.

**The limit.** The check resolves the name, then fetch resolves it again to connect. A DNS server that answers a public address to the first lookup and a private one to the second (DNS rebinding) gets past it. Closing that gap means checking the address fetch actually connects to — an undici `Agent` with a `connect.lookup` that refuses private answers, passed as the client's `dispatcher` — or an egress rule (a VPC without a route to the metadata endpoint, an egress proxy). The check stops the plain case: a link someone handed in that points at an internal host.

**Redirects.** fetch would follow a redirect to any host, unchecked. On an absolute URL the client follows them itself, up to five hops, each checked like the first. A hop to another origin carries only `accept`, `accept-encoding`, `range`, `user-agent` and the `if-*` headers: a credential can sit under any name, and the next host is not the one it was meant for. Only `GET` and `HEAD` follow; any other method — and a sixth hop — gets the 3xx as `http.status`. A `baseUrl` path keeps fetch's own redirect handling.

**Not rebuilt.** The client hands fetch the URL string as the caller passed it, only dropping a `#fragment` — it never rebuilds the query, which a signature covers byte for byte. fetch still parses it as a WHATWG URL: a character outside the URL grammar (a space, `"`, `<`, `>`, `'` in the query) is percent-encoded, dot segments collapse, the host is lower-cased. A canonical presigned URL comes through unchanged. A redirect hop is sent as the parsed `Location`. A call's `query` is appended after the URL's own — but a SigV4 signature covers every query parameter, so one added to a presigned URL has to be signed with it, or S3 answers 403.

**One circuit per origin.** An absolute URL goes through a circuit of its origin's (`https://bucket.s3.amazonaws.com`), not the client's: the hosts behind one client are unrelated, and a run of dead links — a DNS failure counts, like any network error — must not cut it off from a healthy bucket. A client keeps up to 256; past that the oldest closed one is dropped. `client.circuitState(origin)` reads one; the transition line carries its `host`. A `baseUrl` path keeps the client's own circuit.

### PUT of a binary part

`put` already sends a `Uint8Array` or `Buffer` as is, with its `content-length`, and returns the response headers. On a client with `absoluteUrls` it takes the presigned part URL. `PUT` is in the default retry methods: an S3 part is idempotent by number, so a retry resends the same bytes to the same part. The `ETag` the multipart completion needs is on `res.headers`; the client does not check it is there — a missing one is the caller's error to raise.

```ts
const res = await this.http.put(partUrl, { body: chunk }) // chunk: Uint8Array of ~8 MB
const etag = res.headers.get('etag')
```

## Circuit breaker

One circuit per client instance, private to it: two apps (or two testing modules) in one process that both name a client `stripe` never trip each other. It is off the resilience registry, so `circuitState('http:stripe')` sees nothing; read it with `client.circuitState()`. An absolute URL has a circuit per origin ([Absolute URLs](#absolute-urls)), read with `client.circuitState(origin)`.

5xx, timeouts and network errors count toward opening. A 4xx, a caller abort or `http.invalid_request` leaves the circuit as it was, and is not retried. An open circuit fails with `http.circuit_open` without sending the request. Once a half-open trial fails, the circuit stays open for the full `resetTimeout`; a trial that succeeds later does not close it.

Each transition writes one line, on top of the call's own line — `warn` when it opens, `info` otherwise:

```json
{"level":"warn","message":"http circuit","client":"stripe","from":"closed","state":"open"}
{"level":"info","message":"http circuit","client":"stripe","from":"open","state":"half-open"}
{"level":"info","message":"http circuit","client":"stripe","from":"half-open","state":"closed"}
```

A failed trial logs `half-open` → `open`. The lines come from `createCircuitBreaker`'s `onStateChange` in `@turystack/nestjs-resilience`.

## Errors

| `code` | `message` | Class | Status | On the error (log only, written snake_case) |
|---|---|---|---|---|
| `http.timeout` | The external service did not answer in time. | `HttpTimeoutError` | 504 | `client`, `timeoutMilliseconds` |
| `http.circuit_open` | The external service is temporarily unavailable. | `HttpCircuitOpenError` | 503 | `client`, `retryAfterMilliseconds` |
| `http.status` | The external service answered with an error. | `HttpStatusError` | 502 | `client`, `status`, `retryAfterMilliseconds` |
| `http.invalid_response` | The external service sent an unexpected response. | `HttpInvalidResponseError` | 502 | `client` |
| `http.unreachable` | The external service could not be reached. | `HttpUnreachableError` | 502 | `client`, `cause` |
| `http.invalid_request` | The request to the external service could not be sent. | `HttpInvalidRequestError` | 500 | `client`, `cause` |
| `http.idle_timeout` | The external service stopped sending data. | `HttpIdleTimeoutError` | 504 | `client`, `idleTimeoutMilliseconds` |
| `http.range_not_satisfiable` | The external service cannot serve the requested range. | `HttpRangeNotSatisfiableError` | 502 | `client`, `status` (416), `size` |
| `http.url_not_allowed` | The URL of the external resource is not allowed. | `HttpUrlNotAllowedError` | 422 | `client`, `cause` |

Each is an `AppError` from `@turystack/exceptions` with the stable `code` on the instance (and as the class' static `code`), a human `message`, and its category's status and `instanceof` (`BadGatewayError`, `GatewayTimeoutError`…). An endpoint that lets one through answers `{ "status_code": 502, "code": "http.status", "message": "The external service answered with an error." }`; the client translates by `code`, under the `http` namespace.

`nestjs-server` spreads `metadata` into our API's error body, so there is none: the body is `code`, `message` and `status_code`. Everything else sits on plain fields, readable in code and written to the client's `http request` line (below), never sent to our API's caller: the client's name on `client` (a configuration key, often the vendor), the provider's status on `HttpStatusError.status`, the wait asked for on `retryAfterMilliseconds` (`HttpStatusError` from `Retry-After`, `HttpCircuitOpenError` from the circuit's remaining open time), the budget on `HttpTimeoutError.timeoutMilliseconds`. The line writes them snake_case (`retry_after_milliseconds`, `timeout_milliseconds`); the TS properties stay camelCase.

A failed call is logged once, by the client: the error it throws is flagged with `markLogged` (`@turystack/exceptions`), so `AppErrorTransform` does not write a second line for it.

`http.invalid_request` means the request could not be sent as composed, and nothing left the process: fetch refused it (a header value with a control character, a URL it cannot send), or the call is malformed (`cause` is `stream_body`, `idempotency_header_missing`, `invalid_accept`, `absolute_url` — an absolute URL on a client without `absoluteUrls` —, `base_url_missing` — a path on a client without `baseUrl` —, `invalid_url` or `invalid_idle_timeout`). It is a 500 because our own code composed the request: not the provider's fault (502), not our caller's (400). One code for both, because the caller handles them the same way — fix the calling code — and a dedicated config code would split one contract in two. It carries nothing from undici, whose message quotes the offending value.

`http.url_not_allowed` is a 422, not a 500: on a client configured for absolute URLs, the URL that gets refused is a link someone handed in, not one our code built. A misconfigured client — an absolute URL where none is allowed — is still `http.invalid_request`. The error never keeps the URL: its query can carry a signature.

`HttpUnreachableError.cause` is the transport code (`ECONNREFUSED`, …), never the raw error: its message can quote the URL with its query string, where a presigned URL keeps its signature. The response body never reaches an error or a log line: it can hold a credential (an OAuth token answer, a presigned link). A caller's `AbortSignal` abort is rethrown as is.

## Log line and metric

```json
{"level":"info","message":"http request","client":"viacep","method":"GET",
 "path":"/01310100/json","status":200,"duration_milliseconds":182,"attempt":1,"request_id":"01J…"}
```

- Every call leaves exactly one line, a call refused before it is sent included (`attempt: 0`). `stream` is the exception, below.
- `info` on 2xx, `warn` on 4xx, `http.range_not_satisfiable`, `http.url_not_allowed` and caller abort, `error` otherwise; failures add `error` (the code), `status` when the provider answered, `timeout_milliseconds` on `http.timeout`, `retry_after_milliseconds` when a `Retry-After` or an open circuit asked for a wait, and `cause` (`ECONNREFUSED`, `stream_body`, …).
- No header is logged: a credential can sit under any name (`x-api-key`, `x-auth-token`), so the line does not depend on the logger's redact. The idempotency key is not a credential: it is logged as `idempotency_key`, as sent (the caller's `idempotencyKey` or the one `auto` generated), so a provider's duplicate can be traced to the call.
- `path` never carries the query string or the fragment. On an absolute URL the line carries `host` (`bucket.s3.amazonaws.com`) and no `path` by default: a link from a third party can carry its token in the path (`/api/webhooks/<id>/<token>`), and the client cannot know the shape. A call's `route`, or a client `logPath` function (given the URL's path), puts one back. The query — where a presigned URL keeps its signature and credential — is never logged, on success or failure, refused or sent. A secret in the path itself is the client's call: `logPath: false` leaves the path out (Slack `/services/T/B/<secret>`), `logPath: (path) => string` redacts it (Telegram `/bot<token>/…`). A call's `route` (`'/v1/customers/:id'`) is logged in place of the filled-in path and wins over `logPath`. A redaction that throws drops the path.

```ts
HttpModule.forFeature('slack', { baseUrl: 'https://hooks.slack.com', logPath: false })
HttpModule.forFeature('telegram', {
  baseUrl: 'https://api.telegram.org',
  logPath: (path) => path.replace(/^\/bot[^/]+/, '/bot***'),
})

await this.http.get(`/v1/customers/${id}`, { route: '/v1/customers/:id' })
```
- Metric: `duration('HttpRequest', duration_milliseconds, { client, method, status })`, where `status` is the HTTP status or the error code. `@turystack/nestjs-observability` is an optional peer; without `ObservabilityModule` there is no metric.

### A stream's two lines

A `stream` is two phases with their own failures: the exchange up to the headers, and a body that can take minutes and break on its own. A line written only at the end would leave a download in progress invisible and would have to carry the attempt history across; a line only at the headers would never record the body. So:

- The `http request` line and the `HttpRequest` metric come when the headers arrive — or when the call fails before them, the only line then. `duration_milliseconds` is the time to the headers.
- An `http stream` line and an `HttpStream` metric come when the body ends, once, whatever ends it: `bytes` read, `duration_milliseconds` from the call's start, `status`, the same `host` and `path`. `info` when read to the end or cancelled by its reader (`cancelled: true`), `warn` when the signal passed to `stream` aborted it (`error: 'aborted'`) — also through `pipeTo(dest, { signal })` with that same signal; a `pipeTo` cancelled by another signal is the reader's cancel, `error` on `http.idle_timeout` (with `idle_timeout_milliseconds`) or `http.unreachable` (with `cause`). Metric: `duration('HttpStream', duration_milliseconds, { client, outcome })`, `outcome` being `complete`, `cancelled` or the error code.

```json
{"level":"info","message":"http request","client":"signed_urls","method":"GET","host":"bucket.s3.amazonaws.com","path":"/:org/:file","status":206,"duration_milliseconds":41,"attempt":1}
{"level":"info","message":"http stream","client":"signed_urls","method":"GET","host":"bucket.s3.amazonaws.com","path":"/:org/:file","status":206,"bytes":734003200,"duration_milliseconds":58210}
```

An error that ends a body is flagged with `markLogged`, as a failed call's is.

## Typed names

The augmentation types the name of both `forFeature` and `@InjectHttpClient`.

```ts
declare module '@turystack/nestjs-http' {
  interface HttpClientRegistry {
    stripe: true
    viacep: true
  }
}
```

## Testing

A test that provides the adapter class itself imports `http.module`:

```ts
import { createHttpTestingModule } from '@turystack/nestjs-http/testing'

const http = createHttpTestingModule({ viacep: { baseUrl: 'https://viacep.com.br/ws' } })
http.mock('viacep').get('/01310100/json').reply(200, { cep: '01310-100' })

const moduleRef = await Test.createTestingModule({
  imports: [http.module],
  providers: [ViaCepAdapter],
}).compile()

await http.close() // closes the MockAgent
```

A test of the adapter module, which registers its own `forFeature`, overrides the client token instead:

```ts
const moduleRef = await Test.createTestingModule({ imports: [ZipCodeModule] })
  .overrideProvider(getHttpClientToken('viacep'))
  .useValue(http.client('viacep'))
  .compile()
```

`http.module` is `forRoot` plus one `forFeature` per client, re-exported, so a provider of the testing module injects them. Do not import it next to the adapter module or an app `forRoot`: the same client name, or a second `forRoot`, fails the boot. A root-level `{ provide: getHttpClientToken(name), useValue }` does not reach an adapter inside its own module either — that module keeps its own client.

`mock(name)` paths are relative to the client's `baseUrl`; an absolute URL (`mock('signed_urls').put('https://bucket.test/key?partNumber=1&X-Amz-Signature=…')`) is intercepted on its own origin, query included. A client with `absoluteUrls` resolves every hostname to `198.51.100.1` (`TEST_HOST_ADDRESS`, a public address) so the private-host check passes without DNS; a literal private IP or `localhost` is still refused, and a test of the resolution sets `absoluteUrls.lookup`. `MockAgent` answers a body in one piece: a test of an idle or broken body needs a real socket. real network is disabled; retries wait 0 milliseconds, unless the mock answers with `Retry-After`. Every client owns its circuit, so each testing module starts closed. `client(name)` gives a client outside Nest. `undici` is an optional peer used only by this entry. To replace a client with a fake when the class under test is provided in the testing module itself: `{ provide: getHttpClientToken('viacep'), useValue: fake }`.
