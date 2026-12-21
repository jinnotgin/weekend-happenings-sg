import logger from "#lib/logger.js";
import { IMAGE_SELECTION_CONFIG, PROMPT_TEMPLATES, LLM_TASK_PREFERENCES } from "#lib/constants.js";
import { IMAGE_SELECTION_RESPONSE_SCHEMA } from "#lib/schemas/index.js";
import { generateJson as geminiGenerateJson } from "#lib/llm-gemini-rest.js";
import { generateJson as openaiGenerateJson } from "#lib/llm-openai.js";
import { generateJson as openrouterGenerateJson } from "#lib/llm-openrouter.js";

function buildImageInputs(savedImages) {
	return savedImages.map(({ preview }, i) => ({
		index: i + 1,
		filename: "preview.webp",
		mimeType: "image/webp",
		base64Data: preview.toString("base64"),
	}));
}

function buildEventContextText(title, description) {
	const safeTitle = title?.trim() || "Untitled Event";
	const safeDescription = description?.trim() || "No description was provided.";
	return [
		`Event title: ${safeTitle}`,
		`Event description: ${safeDescription}`,
		`Rank the relevant images, best cover first.`,
	].join("\n");
}

function buildGeminiContents(eventContext, imageInputs) {
	const parts = [{ text: eventContext }];
	parts.push({
		text: `There are ${imageInputs.length} candidate photos, each introduced by "Candidate <number>". Use the actual image content to decide which best fits the event.`,
	});

	for (const input of imageInputs) {
		parts.push({ text: `Candidate ${input.index}: ${input.filename}` });
		parts.push({
			inline_data: {
				mime_type: input.mimeType,
				data: input.base64Data,
			},
		});
	}

	return [
		{
			role: "user",
			parts,
		},
	];
}

function buildOpenAiMessages(systemMessage, eventContext, imageInputs) {
	const content = [
		{ type: "text", text: eventContext },
		{
			type: "text",
			text: `There are ${imageInputs.length} candidate photos. Each candidate is described before its image attachment.`,
		},
	];

	for (const input of imageInputs) {
		content.push({
			type: "text",
			text: `Candidate ${input.index}: ${input.filename}`,
		});
		content.push({
			type: "image_url",
			image_url: {
				url: `data:${input.mimeType};base64,${input.base64Data}`,
			},
		});
	}

	return [
		{
			role: "system",
			content: systemMessage,
		},
		{
			role: "user",
			content,
		},
	];
}

function getMaxCandidatesForProvider(provider) {
	const providerCaps = IMAGE_SELECTION_CONFIG.MAX_IMAGE_CANDIDATES_BY_PROVIDER;
	const providerCap =
		provider && providerCaps && typeof providerCaps === "object" && typeof providerCaps[provider] === "number"
			? providerCaps[provider]
			: null;

	const defaultCap = IMAGE_SELECTION_CONFIG.MAX_IMAGE_CANDIDATES;
	if (typeof providerCap === "number" && providerCap > 0) {
		return providerCap;
	}
	if (typeof defaultCap === "number" && defaultCap > 0) {
		return defaultCap;
	}
	return 1;
}

// Second pass when the strict review rejects every candidate. Still refuses anything
// about a different event, but accepts what can stand in for a photo of this one.
const RELAXED_SELECTION_NOTE =
	"Second pass: the strict review found no suitable photograph. Choose the single best image that a visitor would still recognise as this event or where it happens: an official poster or flyer, a photo of the venue or the setting, or an image of the featured brand or character. Still return {\"images\":[]} if every candidate is about a different event, a different edition, or is only a logo, an icon or unreadable.";

export async function selectEventImages({ eventTitle, eventDescription, savedImages = [], relaxed = false }) {
	const imageInputs = buildImageInputs(savedImages);

	if (imageInputs.length === 0) {
		logger.warn("Image selection: No valid images available to evaluate.");
		return null;
	}

	const preferenceOrder = LLM_TASK_PREFERENCES.IMAGE_SELECTION.ORDERED ?? [];

	if (preferenceOrder.length === 0) {
		logger.warn("Image selection: No LLM preferences configured.");
		return null;
	}

	const eventContext = buildEventContextText(eventTitle, eventDescription);
	const systemInstruction = relaxed
		? PROMPT_TEMPLATES.SELECT_EVENT_IMAGE_SYSTEM_MESSAGE + "\n" + RELAXED_SELECTION_NOTE
		: PROMPT_TEMPLATES.SELECT_EVENT_IMAGE_SYSTEM_MESSAGE;
	const responseSchema = {
		name: "EventImageSelection",
		schema: IMAGE_SELECTION_RESPONSE_SCHEMA,
	};

	let lastError = null;

	for (const preference of preferenceOrder) {
		const provider = preference?.PROVIDER;
		const model = preference?.MODEL;
		// Per-entry OPTIONS from LLM_TASK_PREFERENCES (see constants.js).
		const reasoningEffort = preference?.OPTIONS?.REASONING_EFFORT;
		if (!provider || !model) {
			continue;
		}

		try {
			const maxCandidates = getMaxCandidatesForProvider(provider);
			const providerImageInputs = imageInputs.slice(0, maxCandidates);

			if (providerImageInputs.length === 0) {
				logger.warn("Image selection: No images available for provider cap", {
					provider,
					model,
					maxCandidates,
				});
				continue;
			}

			if (providerImageInputs.length < imageInputs.length) {
				logger.info("Image selection: Applying provider-specific image cap", {
					provider,
					model,
					maxCandidates,
					originalCandidates: imageInputs.length,
					providerCandidates: providerImageInputs.length,
				});
			}

			let rawJson;
			if (provider === "gemini") {
				rawJson = await geminiGenerateJson("", {
					signal: AbortSignal.timeout(45000),
					model,
					systemInstruction,
					contents: buildGeminiContents(eventContext, providerImageInputs),
					responseSchema,
					responseMimeType: "application/json",
					reasoningEffort,
				});
			} else if (provider === "openai") {
				rawJson = await openaiGenerateJson("", {
					model,
					messages: buildOpenAiMessages(systemInstruction, eventContext, providerImageInputs),
					responseSchema,
				});
			} else if (provider === "openrouter") {
				rawJson = await openrouterGenerateJson("", {
					model,
					messages: buildOpenAiMessages(systemInstruction, eventContext, providerImageInputs),
					responseSchema,
					reasoningEffort,
				});
			} else {
				logger.warn("Image selection: Unsupported provider", {
					provider,
				});
				continue;
			}

			const parsed = JSON.parse(rawJson);
			if (!Array.isArray(parsed?.images)) throw Error("Invalid image response");
			return parsed.images.filter((image) => providerImageInputs.some((input) => input.index === image?.id));
		} catch (error) {
			lastError = error;
			logger.warn("Image selection: Provider failed", {
				provider,
				model,
				errorMessage: error?.message,
			});
		}
	}

	if (lastError) {
		logger.error("Image selection: All providers failed", {
			errorMessage: lastError?.message,
		});
	}

	return null;
}
