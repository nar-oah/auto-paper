import { paperRequest } from '../../../paper.server';
import type { RequestHandler } from './$types';

const handle: RequestHandler = ({ request, params }) => paperRequest(request, 'paper', params.id);

export { handle as GET, handle as POST, handle as DELETE };
