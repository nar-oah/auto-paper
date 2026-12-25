import { handleRequest } from "./api";
import { handleQueue } from "./queue";

export default {
	fetch: handleRequest,
	queue: handleQueue,
} satisfies ExportedHandler<Env>;
