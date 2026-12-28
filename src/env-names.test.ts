import { describeEnvNamesInDocs } from '@turystack/nestjs-config/testing'

describeEnvNamesInDocs({
	notEnv: [
		'URL',
	],
	projectOwned: [
		'STRIPE_SECRET_KEY',
	],
	testFileUrl: import.meta.url,
})
