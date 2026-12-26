import { paperRequest } from '../../../paper.server';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ request, params }) =>
	paperRequest(request, 'submission', params.id);
