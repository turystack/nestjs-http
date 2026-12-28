import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { afterEach, describe, expect, it } from 'vitest'

import type { HttpClient } from '@/http.client.js'
import { HttpStatusError } from '@/http.errors.js'
import { InjectHttpClient } from '@/inject-http-client.js'
import { createHttpTestingModule, type HttpTestingModule } from '@/testing.js'

@Injectable()
class StripeAdapter {
	constructor(@InjectHttpClient('stripe') readonly httpClient: HttpClient) {}
}

let http: HttpTestingModule | undefined

afterEach(async () => {
	await http?.close()
	http = undefined
})

describe('createHttpTestingModule', () => {
	it('mocks a client relative to its baseUrl, as in the docs', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})
		http.mock('viacep').get('/01310100/json').reply(200, {
			cep: '01310-100',
		})

		const response = await http.client('viacep').get('/01310100/json')

		expect(response.data).toEqual({
			cep: '01310-100',
		})
	})

	it('hands out one client per name', () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})

		expect(http.client('viacep')).toBe(http.client('viacep'))
	})

	it('refuses an unknown name', () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
			},
		})

		expect(() => http?.mock('stripe')).toThrow(
			"[createHttpTestingModule] no client 'stripe' — configured clients: viacep",
		)
	})

	it('blocks real network access', async () => {
		http = createHttpTestingModule({
			viacep: {
				baseUrl: 'https://viacep.com.br/ws',
				retry: false,
			},
		})

		await expect(
			http.client('viacep').get('/unmocked/json'),
		).rejects.toMatchObject({
			code: 'http.unreachable',
			message: 'The external service could not be reached.',
		})
	})

	it('keeps retry off when the defaults turn it off', async () => {
		http = createHttpTestingModule(
			{
				viacep: {
					baseUrl: 'https://viacep.com.br/ws',
				},
			},
			{
				defaults: {
					retry: false,
				},
			},
		)
		const pool = http.mock('viacep')

		pool.get('/x').reply(503, '')
		pool.get('/x').reply(200, '')

		await expect(http.client('viacep').get('/x')).rejects.toBeInstanceOf(
			HttpStatusError,
		)
		expect(http.agent.pendingInterceptors()).toHaveLength(1)
	})

	it('validates every client when created, as the boot does', () => {
		expect(() =>
			createHttpTestingModule({
				partner: {
					baseUrl: 'https://partner.test',
					retry: {
						methods: [
							'POST',
						],
					},
				},
			}),
		).toThrow("client 'partner' retries POST without idempotency")
	})

	it('gives module the clients over forRoot and forFeature', async () => {
		http = createHttpTestingModule(
			{
				stripe: {
					baseUrl: 'https://api.stripe.com/v1',
				},
				viacep: {
					baseUrl: 'https://viacep.com.br/ws',
				},
			},
			{
				defaults: {
					timeout: 1_000,
				},
			},
		)
		http.mock('stripe').get('/balance').reply(200, {
			available: [],
		})

		const moduleRef = await Test.createTestingModule({
			imports: [
				http.module,
			],
			providers: [
				StripeAdapter,
			],
		}).compile()
		const { httpClient: client } = moduleRef.get(StripeAdapter)

		expect(client.name).toBe('stripe')
		await expect(client.get('/balance')).resolves.toMatchObject({
			data: {
				available: [],
			},
		})
		expect(
			(
				client as unknown as {
					_options: {
						timeout: number
					}
				}
			)._options.timeout,
		).toBe(1_000)
		await moduleRef.close()
	})
})
