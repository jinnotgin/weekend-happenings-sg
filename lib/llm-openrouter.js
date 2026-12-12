import OpenAI from "openai";
import logger from "#lib/logger.js";
import { OPENROUTER } from "#lib/constants.js";
import {
	parseOrRecoverJsonString,
	trimNewLines,
	removeMarkdownSyntax,
	stitchStrings,
} from "#lib/utils.js";
import { OPENROUTER_API_KEY } from "#config/secrets.js";

if (!OPENROUTER_API_KEY && !process.env.OPENROUTER_API_KEY) {
	logger.warn(
		"OPENROUTER_API_KEY is not set. OpenRouter requests will fail until it is configured."
	);
}

const openrouter = new OpenAI({
	apiKey: OPENROUTER_API_KEY ?? process.env.OPENROUTER_API_KEY,
	baseURL: "https://openrouter.ai/api/v1",
});

const usageTotals = new Map();
export function openRouterUsage() {
	return Object.fromEntries(usageTotals);
}

const CONTENT_PREVIEW_LENGTH = 120;

function summarizeStringContent(content, previewLength = CONTENT_PREVIEW_LENGTH) {
	if (typeof content !== "string") {
		return { type: typeof content };
	}

	return {
		length: content.length,
		preview:
			content.length > previewLength
				? `${content.slice(0, previewLength)}... [truncated ${
						content.length - previewLength
				  } chars]`
				: content,
	};
}

function summarizeMessages(messages = []) {
	return messages.map(({ role, content }) => ({
		role,
		...summarizeStringContent(content),
	}));
}

function summarizeCompletion(completion) {
	if (!completion) {
		return undefined;
	}

	return {
		id: completion.id,
		model: completion.model,
		usage: completion.usage,
		choices: Array.isArray(completion.choices)
			? completion.choices.map(({ finish_reason, message }) => ({
					finish_reason,
					...summarizeStringContent(message?.content),
			  }))
			: undefined,
	};
}

function summarizeResponses(responsesList = []) {
	return responsesList.map((response) => summarizeStringContent(response));
}

// OpenAI-SDK errors carry the HTTP status and the provider's message on separate fields.
function describeSdkError(error) {
	const status = error?.status ? `HTTP ${error.status}` : null;
	const providerMessage = error?.error?.message ?? error?.message;
	return [status, providerMessage].filter(Boolean).join(": ") || "unknown error";
}

async function generateJson(promptStr, options) {
	try {
		const responsesList = await _generateJson(promptStr, options);
		return combineJsonResponses(responsesList);
	} catch (error) {
		// Warning, not error: the LLM gateway may still fall back to another model.
		logger.warn(`OpenRouter: ${options?.model ?? "default model"} failed: ${describeSdkError(error)}`, {
			model: options?.model,
			status: error?.status,
			error,
		});
		throw error;
	}
}

// Sampling params (temperature/top_p/frequency_penalty/presence_penalty) are only sent when
// the caller sets them: Anthropic models reject non-default values and OpenAI reasoning models
// (e.g. GPT-6 Luna) do not list them in supported_parameters.
const SAMPLING_PARAM_KEYS = [
	"temperature",
	"top_p",
	"frequency_penalty",
	"presence_penalty",
];

const REASONING_EFFORTS = new Set([
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

// Maps our REASONING_EFFORT option to OpenRouter's unified `reasoning` field:
// { effort: "none" } disables reasoning; other values set effort. Models with mandatory
// reasoning (e.g. google/gemini-3.5-flash-lite) reject "none", so it is sent as "minimal".
// Allowed values per model: GET /api/v1/models -> reasoning.supported_efforts.
function buildReasoningField(model, reasoningEffort) {
	if (typeof reasoningEffort !== "string") return undefined;
	const effort = reasoningEffort.toLowerCase();
	if (!REASONING_EFFORTS.has(effort)) {
		logger.warn("OpenRouter: Ignoring unknown reasoning effort", {
			model,
			reasoningEffort,
		});
		return undefined;
	}
	if (effort === "none" && typeof model === "string" && model.startsWith("google/")) {
		return { effort: "minimal" };
	}
	return { effort };
}

async function _generateJson(promptStr = "", options = {}) {
	const {
		model = OPENROUTER.DEFAULT_MODEL,
		systemMessage = "",
		prevAssistantMessages = [],
		responseSchema,
		responseFormat,
		messages,
		reasoningEffort,
	} = options;

	const hasCustomMessages = Array.isArray(messages) && messages.length > 0;
	const builtMessages = hasCustomMessages
		? messages
		: buildDefaultMessages(promptStr, systemMessage, prevAssistantMessages);

	logger.info(`OpenRouter: Generating JSON using ${model}...`);
	const resolvedResponseFormat = resolveOpenAiResponseFormat({
		responseSchema,
		responseFormat,
	});

	const requestBody = {
		model,
		response_format: resolvedResponseFormat,
		messages: builtMessages,
	};
	for (const key of SAMPLING_PARAM_KEYS) {
		if (typeof options[key] === "number") {
			requestBody[key] = options[key];
		}
	}
	const reasoning = buildReasoningField(model, reasoningEffort);
	if (reasoning) {
		requestBody.reasoning = reasoning;
	}

	const completion = await openrouter.chat.completions.create(requestBody);

	const totals = usageTotals.get(model) ?? { calls: 0, reportedUsd: 0, missingCost: 0 };
	totals.calls++;
	if (Number.isFinite(completion.usage?.cost)) totals.reportedUsd += completion.usage.cost;
	else totals.missingCost++;
	usageTotals.set(model, totals);
	logger.info("OpenRouter: JSON Generation Stopped", {
		messageCount: builtMessages.length,
		messages: summarizeMessages(builtMessages),
		completion: summarizeCompletion(completion),
	});

	if (completion?.error) {
		throw new Error(
			`OpenRouter returned an error: ${completion.error?.message ?? JSON.stringify(completion.error)}`
		);
	}

	const choice = completion?.choices?.[0];
	if (!choice) {
		throw new Error("OpenRouter returned no choices");
	}

	const finishReason = choice.finish_reason;
	let responsesList = [...prevAssistantMessages, choice.message?.content ?? ""];

	if (finishReason === "length" && !hasCustomMessages) {
		logger.info(
			"OpenRouter: Response was incomplete, attempting to continue response..."
		);
		responsesList = await _generateJson(promptStr, {
			...options,
			prevAssistantMessages: responsesList,
		});
	}

	return responsesList;
}

function buildDefaultMessages(promptStr, systemMessage, prevAssistantMessages = []) {
	const messages = [
		{
			role: "system",
			content: systemMessage,
		},
		{
			role: "user",
			content: promptStr,
		},
	];

	for (const messageStr of prevAssistantMessages) {
		messages.push({
			role: "assistant",
			content: messageStr,
		});
	}
	if (prevAssistantMessages.length > 0) {
		messages.push({
			role: "user",
			content:
				"please continue where you left off, in the same format as system message. if you were returning a JSON array, please repeat the last item that was cutoff.",
		});
	}

	return messages;
}

function resolveOpenAiResponseFormat({ responseSchema, responseFormat }) {
	if (responseFormat && typeof responseFormat === "object") {
		return responseFormat;
	}

	if (responseSchema && typeof responseSchema === "object") {
		const { name, schema } = responseSchema;
		const schemaName =
			typeof name === "string" && name.trim().length > 0
				? name.trim()
				: "StructuredJson";
		const schemaDefinition =
			schema && typeof schema === "object" ? schema : responseSchema;

		return {
			type: "json_schema",
			json_schema: {
				name: schemaName,
				schema: schemaDefinition,
			},
		};
	}

	return { type: "json_object" };
}

function combineJsonResponses(responsesList) {
	logger.info("OpenRouter: combineJsonResponses starting", {
		responseCount: Array.isArray(responsesList) ? responsesList.length : 0,
		responses: summarizeResponses(responsesList),
	});

	if (!Array.isArray(responsesList)) {
		throw new Error("responsesList must be an array.");
	}

	if (responsesList.length === 0) {
		throw new Error("responsesList is empty");
	}

	if (responsesList.length === 1) {
		logger.info("combineJsonResponses: Only 1 response found, returning that.");
		return responsesList[0];
	}

	logger.info(
		"combineJsonResponses: Attempting to simply concatenate all responses strings together"
	);
	let dataObject = null;
	try {
		dataObject = parseOrRecoverJsonString(
			responsesList.map((item) => trimNewLines(item)).join("")
		);
	} catch (error) {
		logger.info(
			"combineJsonResponses: Unable to parse concatenated responses, attempting recovery strategies",
			{ errorMessage: error?.message }
		);
	}
	if (dataObject) {
		return JSON.stringify(dataObject);
	}

	try {
		const combinedResponseStr = responsesList.reduce((acc, item) => {
			if (acc === "") {
				return item;
			}

			logger.info(
				"combineJsonResponses: Attempting to stitch responses together by finding common overlap",
				{
					accSummary: summarizeStringContent(acc),
					itemSummary: summarizeStringContent(item),
				}
			);
			const stitched = stitchStrings(
				removeMarkdownSyntax(acc),
				removeMarkdownSyntax(item)
			);
			if (stitched) {
				return stitched;
			}

			logger.info(
				"combineJsonResponses: Unable to stitch responses. Last fallback: parsing each response separately."
			);
			logger.info(
				"combineJsonResponses: Attempting to recover usable JSON from the 2 responses separately"
			);
			return JSON.stringify([
				...parseOrRecoverJsonString(acc),
				...parseOrRecoverJsonString(item),
			]);
		}, "");

		return combinedResponseStr;
	} catch (error) {
		logger.error(
			`combineJsonResponses error: Unable to combine responses: ${error.message}`,
			{ responses: summarizeResponses(responsesList) }
		);
		throw error;
	}
}

export { generateJson };
