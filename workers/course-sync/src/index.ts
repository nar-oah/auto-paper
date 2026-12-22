import { handleRequest } from './api';
import { handleQueue, startSync } from './sync';

export default {
	fetch: handleRequest,
	queue: handleQueue,
	async scheduled(_controller, env) {
		await startSync(env);
	},
} satisfies ExportedHandler<Env>;
