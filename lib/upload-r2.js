import fs from "fs";
import path from "path";
import logger from "#lib/logger.js";
import {
	S3Client,
	ListObjectsV2Command,
	PutObjectCommand,
	GetObjectCommand,
	DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import {
	R2_ACCOUNT_ID,
	R2_BUCKET_NAME,
	R2_ACCESS_KEY_ID,
	R2_SECRET_ACCESS_KEY,
} from "#config/secrets.js";

const r2Destination = new S3Client({
	region: "auto",
	endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
	credentials: {
		accessKeyId: R2_ACCESS_KEY_ID,
		secretAccessKey: R2_SECRET_ACCESS_KEY,
	},
});

const deleteFolder = async (bucket, folder, keep = new Set()) => {
	let continuationToken;

	do {
		const listParams = {
			Bucket: bucket,
			Prefix: folder, // Folder name in the bucket
			ContinuationToken: continuationToken,
		};

		const listedObjects = await r2Destination.send(
			new ListObjectsV2Command(listParams)
		);

		if (listedObjects.KeyCount === 0) return;
		if (!Array.isArray(listedObjects?.Contents)) {
			throw new Error("Folder does not exist");
		}

		if (listedObjects?.Contents.length === 0) return;

		const deleteParams = {
			Bucket: bucket,
			Delete: { Objects: listedObjects.Contents.filter(({Key}) => !keep.has(Key)).map(({ Key }) => ({ Key })) },
		};
		if (deleteParams.Delete.Objects.length) await r2Destination.send(new DeleteObjectsCommand(deleteParams));

		continuationToken = listedObjects.NextContinuationToken;
	} while (continuationToken);
};

const uploadFolder = async (sourceFolderPath, bucket, destinationFolder) => {
	const files = fs.readdirSync(sourceFolderPath);

	async function put(file) {
		const Body = await fs.promises.readFile(path.join(sourceFolderPath, file));
		const ContentType = {".json":"application/json",".webp":"image/webp",".jpg":"image/jpeg",".jpeg":"image/jpeg",".png":"image/png"}[path.extname(file)];
		await r2Destination.send(new PutObjectCommand({
			Bucket:bucket, Key:destinationFolder + "/" + file, Body, ContentType,
		}));
	}
	// Keep the previous manifest usable while transferring the larger gallery payload.
	const assets = files.filter(name => !name.endsWith(".json"));
	for (let i=0; i<assets.length; i+=8) await Promise.all(assets.slice(i,i+8).map(put));
	for (const name of files.filter(name => name.endsWith(".json") && name !== "events.json")) await put(name);
	if (files.includes("events.json")) await put("events.json");
	return files;
};

const listArchiveFolders = async (bucket, prefix = "archive-") => {
	const folders = new Set();
	let continuationToken;

	do {
		const listParams = {
			Bucket: bucket,
			Prefix: prefix,
			ContinuationToken: continuationToken,
		};

		const listedObjects = await r2Destination.send(
			new ListObjectsV2Command(listParams)
		);

		const contents = Array.isArray(listedObjects?.Contents)
			? listedObjects.Contents
			: [];

		for (const { Key } of contents) {
			if (typeof Key !== "string") continue;

			const [folder] = Key.split("/");
			if (folder) {
				folders.add(folder);
			}
		}

		continuationToken = listedObjects.NextContinuationToken;
	} while (continuationToken);

	return Array.from(folders);
};

const cleanupOldArchives = async (bucket, retainCount = 30) => {
	const archiveFolders = await listArchiveFolders(bucket);

	if (archiveFolders.length <= retainCount) return;

	archiveFolders.sort(); // Lexicographic order aligns with timestamp format
	const foldersToDelete = archiveFolders.slice(
		0,
		archiveFolders.length - retainCount
	);

	for (const folder of foldersToDelete) {
		try {
			await deleteFolder(bucket, `${folder}/`);
		} catch (error) {
			logger.error(`Failed to delete R2 archive folder ${folder}: ${error?.message}`, { folder, error });
		}
	}
};

const uploadAndUpdateLatest = async (sourceFolderPath) => {
	try {
		const now = new Date();
		const archiveFolder = `archive-${now.getFullYear()}${String(
			now.getMonth() + 1
		).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(
			now.getHours()
		).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(
			now.getSeconds()
		).padStart(2, "0")}`;

		const uploadedFiles = await uploadFolder(sourceFolderPath, R2_BUCKET_NAME, archiveFolder);
		await uploadFolder(sourceFolderPath, R2_BUCKET_NAME, "latest");
		await deleteFolder(R2_BUCKET_NAME, "latest/", new Set(uploadedFiles.map(name => "latest/" + name)));

		// Enforce archive retention
		await cleanupOldArchives(R2_BUCKET_NAME);

		// Callers use archiveFolder to record durable keys (e.g. thumbnails reused next run).
		return { archiveFolder, uploadedFiles };
	} catch (error) {
		logger.error(`R2 upload failed: ${error?.message}`, { sourceFolderPath, error });
		return false;
	}
};

// Downloads one object (e.g. a previous run's thumbnail) to destinationPath. Returns false
// when the object is missing or unreadable; never throws.
const downloadObject = async (key, destinationPath) => {
	try {
		const response = await r2Destination.send(
			new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key })
		);
		const bytes = await response.Body.transformToByteArray();
		await fs.promises.mkdir(path.dirname(destinationPath), { recursive: true });
		await fs.promises.writeFile(destinationPath, bytes);
		return true;
	} catch (error) {
		logger.warn("Unable to download object from R2", { key, errorMessage: error?.message });
		return false;
	}
};

export { r2Destination, uploadAndUpdateLatest, downloadObject };
