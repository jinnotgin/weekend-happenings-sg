import logger from "#lib/logger.js";
import {
	GOOGLE_WEB_SEARCH_API_KEY,
	GOOGLE_WEB_SEARCH_ENGINE_ID,
} from "#config/secrets.js";

function summarizeWebResponse(webResponse) {
	const items = Array.isArray(webResponse?.items) ? webResponse.items : [];
	const topItems = items.slice(0, 3).map((item) => ({
		title: item?.title ?? null,
		displayLink: item?.displayLink ?? null,
		link: item?.link ?? null,
	}));

	return {
		totalItems: items.length,
		searchTime: webResponse?.searchInformation?.formattedSearchTime ?? null,
		topItems,
	};
}

async function googleSearchSingapore(query, type = "web", pages = 1) {
	const endpointsMap = {
		web: "https://customsearch.googleapis.com/customsearch/v1",
		// Same endpoint and key; searchType=image returns image files with their page.
		image: "https://customsearch.googleapis.com/customsearch/v1",
	};
	if (!Object.keys(endpointsMap).includes(type)) {
		throw new Error("Invalid search type.");
	}

	const endpoint = endpointsMap[type];
	const baseParams = {
		cr: "countrySG",
		lr: "lang_en",
		safe: "active",
		key: GOOGLE_WEB_SEARCH_API_KEY,
		cx: GOOGLE_WEB_SEARCH_ENGINE_ID,
		q: query,
		num: 10, // Number of results per page (max 10 for free tier)
		...(type === "image" ? { searchType: "image", imgType: "photo" } : {}),
	};

	let combinedResult = null;

	try {
		for (let i = 0; i < pages; i++) {
			const params = {
				...baseParams,
				start: i * 10 + 1, // Start index for each page
			};

			const searchParams = new URLSearchParams(params);
			const url = `${endpoint}?${searchParams.toString()}`;

			const response = await fetch(url, {signal:AbortSignal.timeout(15000)});

			if (!response.ok) {
				const bodyPreview = await readBodyPreview(response);
				logger.error(
					`googleSearchSingapore: Google Custom Search returned HTTP ${response.status} ${response.statusText}`,
					{ query, page: i + 1, status: response.status, bodyPreview }
				);
				throw new Error(
					`Google Custom Search returned HTTP ${response.status} ${response.statusText}`
				);
			}

			const data = await response.json();

			if (combinedResult === null) {
				combinedResult = data;
			} else {
				// Append items from subsequent pages
				combinedResult.items = combinedResult.items.concat(data.items || []);
			}
		}

		return combinedResult;
	} catch (error) {
		logger.error(`googleSearchSingapore: Search failed for "${query}": ${error.message}`, {
			query,
			errorMessage: error.message,
		});
		return null;
	}
}

async function readBodyPreview(response, maxLength = 300) {
	try {
		return (await response.text()).slice(0, maxLength);
	} catch {
		return null;
	}
}

async function getSearchResultsUrls(query, pages = 1) {
	// Perform a web search
	const webResponse = await googleSearchSingapore(query, "web", pages);

	logger.info(`Google Search results for: ${query}`, summarizeWebResponse(webResponse));

	// Extract all result's urls
	let urls =
		webResponse?.items?.map((item) => item?.link || null).filter(Boolean) || [];

	return urls;
}

// Image results as gallery candidates: { url, source, width, height }.
async function googleImageSearchSingapore(query) {
	const response = await googleSearchSingapore(query, "image");
	return (response?.items || [])
		.filter((item) => item?.link)
		.map((item) => ({
			url: item.link,
			source: item.image?.contextLink ?? null,
			width: Number(item.image?.width) || null,
			height: Number(item.image?.height) || null,
			title: item.title ?? "",
		}));
}

export { getSearchResultsUrls, googleSearchSingapore, googleImageSearchSingapore };
