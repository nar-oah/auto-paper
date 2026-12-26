import { handleRequest } from "./api";
import { handleQueue } from "./sync";

export default {
	fetch: handleRequest,
	queue: handleQueue,
} satisfies ExportedHandler<Env>;
