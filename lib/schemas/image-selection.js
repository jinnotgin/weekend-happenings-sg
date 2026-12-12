export const IMAGE_SELECTION_RESPONSE_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["images"],
	properties: {
		images: {
			type: "array",
			maxItems: 5,
			items: {
				type: "object",
				additionalProperties: false,
				required: ["id", "type", "alt"],
				properties: {
					id: { type: "integer" },
					type: { type: "string", enum: ["photo", "poster", "illustration"] },
					alt: { type: "string", maxLength: 180 },
				},
			},
		},
	},
};
