"use server";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "~/env";
import { auth } from "@clerk/nextjs/server";
import { v4 as uuidv4 } from "uuid";
import { db } from "~/server/db";
import { normalizeClipMode, type ClipMode } from "~/schemas/clip-mode";

export async function generateUploadUrl(fileInfo: {
  filename: string;
  contentType: string;
  clipMode?: ClipMode;
}): Promise<{
  success: boolean;
  signedUrl: string;
  key: string;
  uploadedFileId: string;
}> {
  const { userId } = await auth();
  if (!userId) throw new Error("Unauthorized");

  const s3Client = new S3Client({
    region: env.AWS_REGION,
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    },
  });

  // Server-side mirror of the client's mp4-only restriction; also prevents
  // slashes or other junk from a raw extension leaking into the S3 key.
  if (!/\.mp4$/i.test(fileInfo.filename)) {
    throw new Error("Only .mp4 files are supported");
  }
  const fileExtension = "mp4";

  const uniqueId = uuidv4();
  const key = `test1/${uniqueId}.${fileExtension}`;

  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET_NAME,
    Key: key,
    ContentType: fileInfo.contentType,
  });

  const signedUrl = await getSignedUrl(s3Client, command, { expiresIn: 600 });

  const uploadedFileDbRecord = await db.uploadedFile.create({
    data: {
      userId: userId,
      s3Key: key,
      displayName: fileInfo.filename,
      clipMode: normalizeClipMode(fileInfo.clipMode),
      uploaded: false,
    },
    select: {
      id: true,
    },
  });

  return {
    success: true,
    signedUrl,
    key,
    uploadedFileId: uploadedFileDbRecord.id,
  };
}
