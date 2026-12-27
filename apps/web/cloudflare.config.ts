import type { CloudflareConfig } from 'cf/config';
import { bindings } from 'cf/config';

export default {
	worker: {
		name: 'auto-paper-web',
		compatibilityDate: '2026-12-17',
		observability: {
			enabled: true
		},
		env: {
			COURSE_SYNC: bindings.worker({
				worker: 'auto-paper-course-sync'
			}),
			PAPER_MANAGEMENT: bindings.worker({
				worker: 'auto-paper-paper-management'
			}),
			PAPER_GENERATION: bindings.worker({
				worker: 'auto-paper-paper-generation'
			}),
			REQUIREMENT_ANALYSIS: bindings.worker({
				worker: 'auto-paper-requirement-analysis'
			})
		}
	}
} satisfies CloudflareConfig;
