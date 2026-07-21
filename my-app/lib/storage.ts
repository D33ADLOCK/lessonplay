import "server-only";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { nanoid } from "nanoid";

let client: S3Client | null = null;

function getS3Client() {
  if (client) {
    return client;
  }

  const endpoint = process.env.R2_S3_ENDPOINT;
  const region = process.env.R2_S3_REGION ?? "auto";
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "R2_S3_ENDPOINT, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY must be configured",
    );
  }

  client = new S3Client({
    endpoint,
    region,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });

  return client;
}

function getBucketName() {
  return process.env.R2_BUCKET_NAME ?? "animeroom";
}

function safeFileName(fileName: string) {
  return fileName
    .trim()
    .replace(/[/\\]/g, "-")
    .replace(/[^\w.\- ]+/g, "")
    .replace(/\s+/g, "-")
    .slice(0, 120);
}

// Create object key to save
export function createAttachmentObjectKey({
  clerkUserId,
  attachmentId,
  fileName,
}: {
  clerkUserId: string;
  attachmentId: string;
  fileName: string;
}) {
  return `attachments/${clerkUserId}/${attachmentId}/${safeFileName(fileName)}`;
}

// Create presigned URL
export async function createPresignedPutUrl({
  objectKey,
  contentType,
  expiresInSeconds = 300,
}: {
  objectKey: string;
  contentType: string;
  expiresInSeconds?: number;
}) {
  const command = new PutObjectCommand({
    Bucket: getBucketName(),
    Key: objectKey,
    ContentType: contentType,
  });

  const uploadUrl = await getSignedUrl(getS3Client(), command, {
    expiresIn: expiresInSeconds,
  });

  return {
    uploadUrl,
    objectKey,
    expiresInSeconds,
  };
}

// Get URL
export async function createPresignedGetUrl({
  objectKey,
  expiresInSeconds = 300,
}: {
  objectKey: string;
  expiresInSeconds?: number;
}) {
  const command = new GetObjectCommand({
    Bucket: getBucketName(),
    Key: objectKey,
  });

  const downloadUrl = await getSignedUrl(getS3Client(), command, {
    expiresIn: expiresInSeconds,
  });

  return {
    downloadUrl,
    objectKey,
    expiresInSeconds,
  };
}

export async function objectExists(objectKey: string) {
  const metadata = await getObjectMetadata(objectKey);
  return metadata.exists;
}

export async function getObjectMetadata(objectKey: string) {
  try {
    const result = await getS3Client().send(
      new HeadObjectCommand({
        Bucket: getBucketName(),
        Key: objectKey,
      }),
    );

    return {
      exists: true,
      contentType: result.ContentType,
      contentLength: result.ContentLength,
    };
  } catch {
    return {
      exists: false,
      contentType: undefined,
      contentLength: undefined,
    };
  }
}

function getPublicUrl(path: string) {
  const publicBaseUrl = process.env.R2_PUBLIC_BASE_URL;

  if (!publicBaseUrl) {
    throw new Error("R2_PUBLIC_BASE_URL must be configured");
  }

  const baseUrl = publicBaseUrl.replace(/\/+$/, "");
  return `${baseUrl}/${path}`;
}

export async function uploadTextObject({
  path,
  body,
  contentType,
}: {
  path: string;
  body: string;
  contentType: string;
}): Promise<{ url: string; path: string }> {
  const s3 = getS3Client();

  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: getBucketName(),
        Key: path,
        Body: body,
        ContentType: contentType,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to upload text object to storage: ${message}`);
  }

  return { url: getPublicUrl(path), path };
}

export type ListedObject = {
  objectKey: string;
  /** Epoch milliseconds, or null when the store did not report a time. */
  lastModifiedMs: number | null;
};

/**
 * Every object under `prefix`, following pagination to the end so a caller that
 * enumerates a chat's objects gets all of them, not just the first page.
 *
 * `LastModified` is carried through rather than discarded: the reconciliation
 * sweep's grace period — the thing that stops a mid-sweep publish from being
 * mistaken for an orphan — is decided entirely on an object's age.
 */
export async function listObjects(prefix: string): Promise<ListedObject[]> {
  const s3 = getS3Client();
  const objects: ListedObject[] = [];
  let continuationToken: string | undefined;

  do {
    const result = await s3.send(
      new ListObjectsV2Command({
        Bucket: getBucketName(),
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );

    for (const object of result.Contents ?? []) {
      if (object.Key) {
        objects.push({
          objectKey: object.Key,
          lastModifiedMs: object.LastModified
            ? object.LastModified.getTime()
            : null,
        });
      }
    }

    continuationToken = result.IsTruncated
      ? result.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return objects;
}

/**
 * Remove one object. S3 delete is already idempotent — deleting a key that is
 * not there succeeds — which is what lets a retried or repeated cleanup
 * converge instead of erroring.
 */
export async function deleteObject(objectKey: string): Promise<void> {
  try {
    await getS3Client().send(
      new DeleteObjectCommand({
        Bucket: getBucketName(),
        Key: objectKey,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to delete object ${objectKey} from storage: ${message}`);
  }
}

export async function uploadGameHtml({
  chatId,
  html,
}: {
  chatId: string;
  html: string;
}): Promise<{ url: string; path: string }> {
  const path = `${chatId}/${nanoid()}.html`;

  try {
    return await uploadTextObject({
      path,
      body: html,
      contentType: "text/html",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to upload game HTML to storage: ${message}`);
  }
}
