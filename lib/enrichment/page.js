import { JSDOM, VirtualConsole } from "jsdom";
import { publicUrl } from "./fetch.js";

// Self-contained so this also runs inside Puppeteer on the original articles.
export function articleRefs(doc = document) {
	let heading = "";
	const refs = [];
	for (const node of doc.querySelectorAll(
		"h1,h2,h3,h4,h5,a[href],img,source[srcset],iframe[src],blockquote[cite],blockquote[data-instgrm-permalink]",
	)) {
		if (node.closest("nav,footer,aside,[role=navigation],[role=contentinfo],.footer,.share,.social-share"))
			continue;
		if (/^H\d$/.test(node.tagName)) {
			heading = node.textContent.trim().slice(0, 160);
			continue;
		}
		const image = node.matches("img,source");
		const srcset = node.dataset.srcset || node.srcset;
		const best = srcset
			?.split(",")
			.map((s) => s.trim().split(/\s+/))
			.sort((a, b) => parseFloat(b[1]) - parseFloat(a[1]))[0]?.[0];
		const value =
			best ||
			node.dataset.src ||
			node.dataset.lazySrc ||
			node.dataset.instgrmPermalink ||
			node.getAttribute("src") ||
			node.getAttribute("href") ||
			node.getAttribute("cite");
		if (!value || /^(#|data:|mailto:|javascript:)/i.test(value)) continue;
		const label = (node.alt || node.textContent || node.title || "")
			.trim()
			.replace(/\s+/g, " ")
			.slice(0, 140);
		const context = node.closest("p,figure,li")?.textContent.trim().slice(0, 220) || "";
		try {
			refs.push({ url: new URL(value, doc.baseURI).href, heading, label, context, image });
		} catch {
			continue;
		}
		if (refs.length >= 600) break;
	}
	return refs;
}

export function parsePage({ url, buffer }) {
	const dom = new JSDOM(buffer, { url, virtualConsole: new VirtualConsole() });
	const doc = dom.window.document;
	const events = [];
	function visit(value) {
		if (Array.isArray(value)) return value.forEach(visit);
		if (!value || typeof value !== "object") return;
		if ([value["@type"]].flat().some((t) => /Event$/i.test(t))) events.push(value);
		visit(value["@graph"]);
		visit(value.mainEntity);
	}
	for (const el of doc.querySelectorAll('script[type="application/ld+json"]')) {
		try {
			visit(JSON.parse(el.textContent));
		} catch {
			/* malformed publisher markup */
		}
	}
	const images = [
		...doc.querySelectorAll(
			'meta[property="og:image"], meta[name="twitter:image"], meta[property="twitter:image"]',
		),
	]
		.map((el) => publicUrl(el.content, url))
		.filter(Boolean);
	const page = {
		url,
		article: Boolean(doc.querySelector('meta[property="og:type"][content="article" i]')) && !events.length,
		title: doc.title + " " + (doc.querySelector("h1")?.textContent || ""),
		images,
		events,
		refs: articleRefs(doc),
	};
	dom.window.close();
	return page;
}
