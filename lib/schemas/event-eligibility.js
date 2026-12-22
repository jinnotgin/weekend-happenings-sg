export const EVENT_KINDS = [
	"activity",
	"temporary_place",
	"permanent_place",
	"not_open_yet",
	"request",
	"notice",
];

export const CHECKED_EVENTS_RESPONSE_SCHEMA = {
	type: "object",
	properties: {
		results: {
			type: "array",
			items: {
				type: "object",
				properties: {
					key: { type: "string" },
					// Before `kind`, so the model states what the item is and then labels it.
					reason: { type: "string" },
					kind: { type: "string", enum: EVENT_KINDS },
				},
				required: ["key", "reason", "kind"],
				additionalProperties: false,
			},
		},
	},
	required: ["results"],
	additionalProperties: false,
};
