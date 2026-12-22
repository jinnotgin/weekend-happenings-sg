import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// The feed as published right now, read from R2 rather than through the public CDN.
export async function loadLiveFeed(download) {
	download ??= (await import("#lib/upload-r2.js")).downloadObject;
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-feed-"));
	try {
		const read = async (name) => {
			if (!(await download(`latest/${name}`, path.join(dir, name)))) throw new Error(`Unable to read the live ${name}`);
			const list = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
			if (!Array.isArray(list)) throw new Error(`The live ${name} is not a list`);
			return list;
		};
		const [events, sources] = await Promise.all([read("events.json"), read("sources.json")]);
		return { events, sources };
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}
