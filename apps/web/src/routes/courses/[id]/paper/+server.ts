import { paperRequest } from '../../../paper.server';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params }) =>
	paperRequest(request, 'paper', params.id);
export const POST = GET;
export const DELETE = GET;
