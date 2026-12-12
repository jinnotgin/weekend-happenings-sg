import { publicUrl } from "./fetch.js";

export const words = (text) =>
	(
		String(text)
			.toLowerCase()
			.match(/[\p{L}\d]+/gu) || []
	).filter((w) => !/^(the|at|of|and|in|a|on|for|to|singapore|sg|20\d\d)$/.test(w));
export function overlap(title, text) {
	const tokens = words(title);
	const found = new Set(words(text));
	return tokens.filter((t) => found.has(t)).length / (tokens.length || 1);
}

export function pathText(url) {
	try {
		return decodeURIComponent(new URL(url).pathname);
	} catch {
		return "";
	}
}

// Evaluate what a visitor can do on a page independently of search position.
export function purpose({ url, title = "", article = false, structured = false }) {
	const path = pathText(url);
	if (
		/(?:^|[\s/-])(speech(?:es)?|transcripts?|remarks|keynote address|press releases?|media releases?)(?:[\s:/-]|$)/i.test(
			(path + " " + title).replace(/[-_]+/g, " "),
		)
	)
		return "commentary";
	if (!structured && (article || /\/(?:news|blogs?|press|newsroom|media-centre|stories)\//i.test(path)))
		return "coverage";
	if (
		structured ||
		/\/(?:events?|whats-on|programmes?|exhibitions?|happenings|calendar-of-events)\/[^/]+/i.test(path)
	)
		return "event";
	return "unknown";
}

export function venueMatch(event, url) {
	if (!publicUrl(url)) return false;
	const labels = new URL(url).hostname
		.split(".")
		.slice(0, -1)
		.map((s) => s.replaceAll("-", ""));
	return (event.locations || []).some((v) =>
		[v?.venue_name, v?.name].some((name) => {
			const key = (name || "")
				.split(",")[0]
				.toLowerCase()
				.replace(/[^a-z0-9]/g, "");
			return key.length >= 6 && labels.includes(key);
		}),
	);
}

export function wrongYear(event, candidate) {
	const dates = (event.title + " " + event.datetime).match(/\b20\d\d\b/g) || [];
	const years = (pathText(candidate.url) + " " + (candidate.title || "")).match(/\b20\d\d\b/g) || [];
	return dates.length > 0 && years.length > 0 && !years.some((y) => dates.includes(y));
}

function eventDomain(event, url) {
	const name = words(event.title).join("");
	if (name.length < 6 || !publicUrl(url)) return false;
	const host = new URL(url).hostname.replace(/^www\./, "").split(".");
	return (
		host[0].replaceAll("-", "").replace(/20\d\d$/, "") === name &&
		(host.length === 2 || (host.length === 3 && /^(com|org|gov|net)$/.test(host[1])))
	);
}

export function mayReplace(event, previous, next) {
	if (!next || !publicUrl(next.url) || purpose(next) === "commentary" || wrongYear(event, next)) return false;
	if (!previous?.url || previous.url === next.url || wrongYear(event, previous) || previous.invalid)
		return true;
	const currentPurpose = purpose(previous);
	const candidatePurpose = purpose(next);
	const specific =
		currentPurpose === "event" &&
		overlap(event.title, (previous.title || "") + " " + pathText(previous.url)) >= 0.6;
	const protectedPage =
		previous.kind === "official" ||
		previous.structured ||
		(specific && !["editorial", "tickets"].includes(previous.kind));
	if (!protectedPage || currentPurpose === "coverage" || currentPurpose === "commentary") return true;
	// Insist on stronger evidence. A tie or an unavailable challenger keeps the existing URL.
	if (candidatePurpose === "coverage" || next.kind !== "official" || next.unavailable) return false;
	if (previous.structured) return false;
	if (next.structured) return true;
	if (eventDomain(event, next.url) && !eventDomain(event, previous.url)) return true;
	const oldPath = pathText(previous.url);
	const newPath = pathText(next.url);
	const sameSite = new URL(previous.url).hostname === new URL(next.url).hostname;
	if (sameSite && !specific) {
		const deeper = newPath.startsWith(oldPath.replace(/\/?$/, "/")) && newPath.length > oldPath.length;
		const moreSpecific = overlap(event.title, newPath) > overlap(event.title, oldPath);
		if ((deeper || candidatePurpose === "event") && moreSpecific) return true;
	}
	if (previous.kind === "official" || venueMatch(event, previous.url)) return false;
	return (
		candidatePurpose === "event" &&
		overlap(event.title, (next.title || "") + " " + pathText(next.url)) >= 0.75
	);
}
