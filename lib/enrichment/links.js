import { publicUrl } from "./fetch.js";

// Curated hints avoid learning a venue domain from a promoter or publisher.
const venues = {
	"gardens by the bay": "gardensbythebay.com.sg",
	"flower dome": "gardensbythebay.com.sg",
	"marina bay sands": "marinabaysands.com",
	"artscience museum": "marinabaysands.com",
	"national gallery singapore": "nationalgallery.sg",
	esplanade: "esplanade.com",
	sentosa: "sentosa.com.sg",
	vivocity: "vivocity.com.sg",
	"jewel changi airport": "jewelchangiairport.com",
	"mandai wildlife reserve": "mandai.com",
	"singapore zoo": "mandai.com",
	"bird paradise": "mandai.com",
	"mandai wildlife east lawn": "mandai.com",
	"national library building": "nlb.gov.sg",
	"singapore indoor stadium": "thekallang.com.sg",
	"singapore expo": "singaporeexpo.com.sg",
	"singapore art museum": "singaporeartmuseum.sg",
	"marina square": "marinasquare.com.sg",
	"city square mall": "citysquaremall.com.sg",
	"millenia walk": "milleniawalk.com",
	"suntec city": "sunteccity.com.sg",
	"national stadium": "thekallang.com.sg",
	"singapore sports hub": "thekallang.com.sg",
	"asian civilisations museum": "acm.nhb.gov.sg",
};
export function venueDomain(name) {
	for (const part of (name || "").toLowerCase().split(/, | at /)) {
		if (Object.hasOwn(venues, part.trim())) return venues[part.trim()];
	}
	return null;
}
const platforms = {
	"instagram.com": "Instagram",
	"facebook.com": "Facebook",
	"tiktok.com": "TikTok",
	"youtube.com": "YouTube",
	"youtu.be": "YouTube",
	"twitter.com": "X",
	"x.com": "X",
	"t.me": "Telegram",
	"threads.net": "Threads",
	"threads.com": "Threads",
};
const matches = (host, domain) => host === domain || host.endsWith("." + domain);
const publishers =
	/(^|\.)(parentsworld|sgpetevents|tickikids|greatdeals|familyatlas|scribblinggeek|districtsixtyfive|fussymama|shioklist|onz|mustvisit|singaporemotherhood|harpersbazaar|elle|luma|sglifestyle|expatliving|everydaypeople|trip|bykido|alvinology|zaobao|eventshub|thesmartlocal|littledayout|thenewageparents|straitstimes|timeout|honeykidsasia|thehoneycombers|mothership|danamic|channelnewsasia|secretspore|sgmagazine|confirmgood|sethlui|sassymamasg)\./i;
const tickets =
	/(^|\.)(feverup|sistic|ticketmaster|eventbrite|peatix|eventpop|ticketmelon|klook|ticketflap|bookmyshow|ticketek)\./i;

export function social(value, entity = "event") {
	if (!publicUrl(value)) return null;
	const url = new URL(value);
	const platform = Object.entries(platforms).find(([domain]) => matches(url.hostname, domain))?.[1];
	if (
		!platform ||
		!url.pathname.slice(1) ||
		/^\/(share|sharer|intent|login|accounts|plugins|dialog|hashtag|explore|search|addstickers|privacy|help|tr)([./]|$)/i.test(
			url.pathname,
		)
	)
		return null;
	const post =
		/^\/(p|reel|reels|watch|shorts|embed|events|stories|permalink)([./]|$)|\/(posts|status|video|videos)\/|^\/[^/]+\/\d+/i.test(
			url.pathname,
		) || url.hostname === "youtu.be";
	if (platform === "TikTok" && !url.pathname.startsWith("/@")) return null;
	if (platform === "Instagram") url.pathname = url.pathname.replace(/\/embed(?:\/captioned)?\/?$/, "/");
	if (platform === "YouTube" && url.pathname.startsWith("/embed/")) {
		const video = url.pathname.split("/")[2];
		if (!video) return null;
		url.pathname = "/watch";
		url.searchParams.set("v", video);
	}
	if (
		/^\/(theedgesingapore|artsrepublic|bykido|thesmartlocal|littledayout|thenewageparents|sassymamasg)\/?$/i.test(
			url.pathname,
		)
	)
		return null;
	url.protocol = "https:";
	url.hash = "";
	for (const key of [...url.searchParams.keys()])
		if (!["v", "id", "story_fbid"].includes(key)) url.searchParams.delete(key);
	return { platform, type: post ? "post" : "profile", entity, url: url.href };
}

const words = (text) =>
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
export function relevantRefs(event, sources) {
	return (event.source || []).flatMap((i) => {
		const page = sources[i];
		return (page?.refs || [])
			.filter((r) => overlap(event.title, r.heading + " " + r.context + " " + r.label) >= 0.6)
			.map((r) => ({ ...r, source: page.url }));
	});
}
export function rank(event, candidates) {
	const venue = event.locations?.[0];
	const domain = venueDomain(venue?.venue_name) || venueDomain(venue?.name);
	const years = (event.title + " " + event.datetime).match(/20\d\d/g) || [];
	const results = new Map();
	for (const candidate of candidates) {
		const url = publicUrl(candidate.url);
		if (!url) continue;
		const { hostname, pathname } = new URL(url);
		if (
			matches(hostname, "linkedin.com") ||
			Object.keys(platforms).some((d) => matches(hostname, d)) ||
			/\.(pdf|jpg|png|webp|zip)$/i.test(pathname)
		)
			continue;
		const title = candidate.title || "";
		if (/\/(speeches|media-releases|press-room-and-publications)\//i.test(pathname)) continue;
		const identity = title + " " + pathname;
		const editions = identity.match(/\b20\d\d\b/g) || [];
		if (years.length && editions.length && !editions.some((y) => years.includes(y))) continue;
		if (tickets.test(hostname) && !candidate.ticket && overlap(event.title, title) < 0.65) continue;
		const known = domain && matches(hostname, domain);
		const trusted =
			Object.values(venues).some((d) => matches(hostname, d)) ||
			[
				"mandai.com",
				"stpi.com.sg",
				"rwsentosa.com",
				"marinabaycountdown.gov.sg",
				"activesgcircle.gov.sg",
				"singaporeoceanarium.com",
			].some((d) => matches(hostname, d));

		const fullMatch = overlap(event.title, identity);
		const series = event.title.split(":")[0];
		const relevance =
			known && series.length >= 6 && series !== event.title
				? Math.max(fullMatch, overlap(series, identity) * 0.75)
				: fullMatch;
		// A festival or touring exhibition can have its own site outside the host venue.
		const brand = words(event.title).join("");
		const microsite =
			brand.length >= 6 &&
			hostname.split(".").some((part) => part.replaceAll("-", "").replace(/20\d\d$/, "") === brand) &&
			relevance >= 0.65;
		const generic =
			/^\/(?:en\/?)?$|\/(calendar-of-events|events|whats-on|mall-happenings|press-room)(\.html)?\/?$/i.test(
				pathname,
			);
		const kind =
			publishers.test(hostname) ||
			/\/(newsroom|news|blogs?)\/|press-release|media-centre|things-to-do-this/i.test(pathname)
				? "editorial"
				: tickets.test(hostname) ||
					  /^(buy|tickets?\d*|booking)\./.test(hostname) ||
					  (candidate.ticket && (!trusted || /book|ticket|register/i.test(url)))
					? "tickets"
					: generic && (known || relevance < 0.8)
						? "venue"
						: trusted || microsite || (candidate.structured && candidate.direct)
							? "official"
							: "details";
		if (relevance < 0.4 && !candidate.direct && !candidate.structured) continue;
		if (kind === "tickets" && (generic || (relevance < 0.5 && !candidate.ticket))) continue;
		if (kind === "details" && relevance < 0.6 && !candidate.structured && !candidate.direct) continue;
		const score =
			relevance * 50 +
			(microsite ? 34 : known ? 22 : trusted ? 15 : 0) +
			(candidate.direct ? 10 : 0) +
			(candidate.structured ? 25 : 0) +
			(editions.length && years.length ? 10 : 0) +
			overlap(venue?.name || "", title + " " + candidate.snippet) * 8 -
			({ editorial: 22, venue: 45, tickets: 8 }[kind] || 0);
		if (!results.has(url) || score > results.get(url).score)
			results.set(url, { ...candidate, url, score, kind });
	}
	return [...results.values()].sort((a, b) => b.score - a.score);
}

export function pageData(event, page) {
	const refs = page.refs.filter((r) => publicUrl(r.url));
	const linked = [];
	const bookingLinks = [];
	const images = [];
	const socials = [];
	const addSocial = (url, entity) => {
		const item = social(publicUrl(url, page.url), entity);
		if (item) socials.push(item);
	};
	const addImage = (value, alt = "") => {
		const url = publicUrl(value, page.url);
		if (url) images.push({ url, alt, source: page.url });
	};
	let structured = false;
	let conflictingEdition = false;
	for (const entry of page.events) {
		if (overlap(event.title, entry.name) < 0.6) continue;
		const year = String(entry.startDate).slice(0, 4);
		if (/^20\d\d$/.test(year) && /20\d\d/.test(event.datetime) && !event.datetime.includes(year)) {
			conflictingEdition = true;
			continue;
		}
		structured = true;
		for (const pic of [entry.image].flat()) addImage(pic?.url || pic?.contentUrl || pic);
		for (const account of [entry.sameAs].flat()) addSocial(account, "event");
		for (const org of [entry.organizer].flat()) {
			for (const account of [org?.sameAs].flat()) addSocial(account, "organiser");
		}
		for (const place of [entry.location].flat()) {
			for (const account of [place?.sameAs].flat()) addSocial(account, "venue");
		}
		for (const offer of [entry.offers].flat()) {
			if (offer?.url)
				linked.push({ url: publicUrl(offer.url, page.url), title: event.title, direct: true, ticket: true });
		}
	}
	for (const pic of page.images) addImage(pic);
	for (const ref of refs) {
		if (ref.image) {
			if (
				!/logo|avatar|icon|sponsor|partner|related events|also like/i.test(
					ref.heading + " " + ref.url + " " + ref.label,
				)
			)
				addImage(ref.url, ref.label);
		} else if (
			/buy tickets|book now|get tickets|register now/i.test(ref.label) &&
			overlap(event.title, ref.label + " " + ref.context + " " + new URL(ref.url).pathname) >= 0.5
		) {
			bookingLinks.push({ url: ref.url, title: ref.label, direct: true, ticket: true });
		} else if (overlap(event.title, ref.label + " " + ref.heading + " " + ref.context) >= 0.6) {
			addSocial(ref.url, "event");
		}
	}
	// Avoid choosing an arbitrary bundle when a page promotes multiple packages.
	const distinct = [...new Map(bookingLinks.map((item) => [item.url, item])).values()];
	if (distinct.length === 1) linked.push(...distinct);
	return { images, socials, linked, structured, wrongEdition: conflictingEdition && !structured };
}
