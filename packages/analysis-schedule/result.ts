import { z } from "zod";

const field = z.string().trim().min(1);
const paperRequirement = z.strictObject({
	titles: z.array(field),
	requirements: z.array(field),
	submissionLocation: field.nullable(),
	submissionRecipient: field.nullable(),
	submissionTime: field.nullable(),
});
export const documentAnalysis = z.strictObject({ requirement: paperRequirement.nullable() });
export type DocumentAnalysis = z.infer<typeof documentAnalysis>;
export type PaperRequirement = z.infer<typeof paperRequirement>;
