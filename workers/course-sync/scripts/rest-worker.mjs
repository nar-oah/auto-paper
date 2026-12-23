// Local verification only. The production entry point always uses the AI binding.
import worker from '../src/index';

export default {
	...worker,
	queue(batch, env) {
		const AI = {
			async run(model, input, options) {
				const response = await env.LOCAL_AI.fetch('https://workers-ai.local/', {
					method: 'POST',
					body: JSON.stringify({ model, input }),
					signal: options.signal,
				});
				const body = await response.json();
				if (!response.ok || !body.success) throw new Error(`${body.errors?.[0]?.code}: Workers AI`);
				return body.result;
			},
		};
		return worker.queue(batch, { ...env, AI });
	},
};
