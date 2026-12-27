import { paperRequest } from '../../../paper.server';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params }) => paperRequest(request, 'pdf', params.id);
