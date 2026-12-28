import { Inject, Injectable, type OnModuleInit } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'

import type { HttpMetrics } from '@/http.types.js'

type ProviderLookup = Pick<ModuleRef, 'get'>

/**
 * Finds `MetricsService` from `@turystack/nestjs-observability`, when the app
 * has it.
 *
 * Observability is an optional peer: the import is lazy and sits in a try, so
 * an app without the package — or without `ObservabilityModule` registered —
 * boots and calls normally, just without the metric. The same scheme
 * `nestjs-context` uses to reach the logger.
 */
@Injectable()
export class HttpMetricsBridge implements OnModuleInit {
	private _metrics?: HttpMetrics

	constructor(
		@Inject(ModuleRef)
		private readonly _moduleRef: ProviderLookup,
	) {}

	/** The metrics sink, once boot found one. */
	get metrics(): HttpMetrics | undefined {
		return this._metrics
	}

	async onModuleInit(): Promise<void> {
		try {
			const { MetricsService } = await import('@turystack/nestjs-observability')

			this._metrics = this._moduleRef.get(MetricsService, {
				strict: false,
			}) as unknown as HttpMetrics
		} catch {
			// Observability not installed or not registered — no metric.
		}
	}
}
