import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";

export function publicUrl(value, base) {
	if (!value || typeof value !== "string") return null;
	try {
		const url = new URL(value, base);
		const host = url.hostname.replace(/^\[|\]$/g, "");
		if (
			!["http:", "https:"].includes(url.protocol) ||
			url.port ||
			url.username ||
			url.password ||
			host === "localhost" ||
			(ipaddr.isValid(host) && ipaddr.process(host).range() !== "unicast")
		)
			return null;
		return url.href;
	} catch {
		return null;
	}
}

// Pin the checked address to the connection, including on every redirect.
async function publicLookup(host, options, callback) {
	try {
		const addresses = (await lookup(host, { all: true })).filter(
			({ address }) => ipaddr.process(address).range() === "unicast",
		);
		if (!addresses.length) throw Error("No public address");
		if (options.all) callback(null, addresses);
		else callback(null, addresses[0].address, addresses[0].family);
	} catch (error) {
		callback(error);
	}
}

export async function fetchAsset(input, image = false) {
	const signal = AbortSignal.timeout(8000);
	const limit = image ? 10_000_000 : 3_000_000;
	let url = publicUrl(input);
	for (let hop = 0; url && hop <= 3; hop++) {
		const client = url.startsWith("https:") ? https : http;
		const response = await new Promise((resolve, reject) => {
			client
				.get(
					url,
					{
						agent: false,
						lookup: publicLookup,
						signal,
						headers: {
							Accept: image ? "image/*" : "text/html",
							"User-Agent": "NowInSG/1.0 (+https://nowinsg.com)",
						},
					},
					resolve,
				)
				.on("error", reject);
		});
		try {
			if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
				url = publicUrl(response.headers.location, url);
				continue;
			}
			const mime = response.headers["content-type"] || "";
			if (response.statusCode !== 200 || !(image ? /^image\//i : /^text\/html/i).test(mime)) {
				throw Object.assign(Error("Unexpected resource " + response.statusCode), {
					status: response.statusCode,
				});
			}
			const chunks = [];
			let bytes = 0;
			for await (const chunk of response) {
				bytes += chunk.length;
				if (bytes > limit) throw Error("Resource too large");
				chunks.push(chunk);
			}
			return { url, buffer: Buffer.concat(chunks) };
		} finally {
			response.destroy();
		}
	}
	throw Error("Invalid URL or too many redirects");
}
