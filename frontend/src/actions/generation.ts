"use server";

import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { revalidatePath } from "next/cache";
import { auth } from "@clerk/nextjs/server";
import { env } from "~/env";
import { inngest } from "~/inngest/client";
import { db } from "~/server/db";

export async function processVideo(uploadedFileId: string) {
  const { userId } = await auth();
  if (!userId) throw new Error("Unauthorized");

  // Atomically claim the file (uploaded false -> true) so concurrent calls
  // can't both dispatch a processing event for the same upload.
  const claimed = await db.uploadedFile.updateMany({
    where: {
      id: uploadedFileId,
      userId,
      uploaded: false,
    },
    data: {
      uploaded: true,
    },
  });

  if (claimed.count === 0) return;

  try {
    await inngest.send({
      name: "process-video-events",
      data: { uploadedFileId, userId },
    });
  } catch (error) {
    console.error("processVideo: inngest.send failed", error);
    // Release the claim and mark failed so the user can retry instead of the
    // file being stranded in 'queued' with uploaded=true forever.
    await db.uploadedFile.updateMany({
      where: { id: uploadedFileId, userId },
      data: { status: "failed", errorMessage: "Failed to queue video for processing." },
    });
    revalidatePath("/dashboard");
    throw new Error("Failed to queue video for processing.");
  }

  revalidatePath("/dashboard");
}

export async function retryProcessing(
  uploadedFileId: string,
): Promise<{ success: boolean; error?: string }> {
  const { userId } = await auth();
  if (!userId) return { success: false, error: "Unauthorized" };

  // Atomically claim the file so concurrent retries can't both dispatch an
  // event; only terminal statuses are eligible.
  const claimed = await db.uploadedFile.updateMany({
    where: {
      id: uploadedFileId,
      userId,
      status: { in: ["failed", "no credits"] },
    },
    data: {
      status: "queued",
      errorMessage: null,
    },
  });

  if (claimed.count === 0) {
    return { success: false, error: "This file can't be retried." };
  }

  try {
    await inngest.send({
      name: "process-video-events",
      data: { uploadedFileId, userId },
    });
  } catch (error) {
    console.error("retryProcessing: inngest.send failed", error);
    // Put the file back in a retryable state so the button still works.
    await db.uploadedFile.updateMany({
      where: { id: uploadedFileId, userId },
      data: { status: "failed" },
    });
    return { success: false, error: "Failed to queue video for processing." };
  }

  revalidatePath("/dashboard");

  return { success: true };
}

export async function getClipPlayUrl(
  clipId: string,
): Promise<{ success: boolean; url?: string; error?: string }> {
  return getClipSignedUrl(clipId);
}

export async function getClipDownloadUrl(
  clipId: string,
): Promise<{ success: boolean; url?: string; error?: string }> {
  // Content-Disposition: attachment makes the browser download instead of
  // navigating to / playing the video.
  return getClipSignedUrl(clipId, { download: true });
}

async function getClipSignedUrl(
  clipId: string,
  opts?: { download?: boolean },
): Promise<{ success: boolean; url?: string; error?: string }> {
  const { userId } = await auth();
  if (!userId) {
    return { success: false, error: "Unauthorized" };
  }

  try {
    const clip = await db.clip.findUniqueOrThrow({
      where: {
        id: clipId,
        userId,
      },
    });

    const s3Client = new S3Client({
      region: env.AWS_REGION,
      credentials: {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      },
    });

    const filename = clip.s3Key.split("/").pop() ?? "clip.mp4";
    const command = new GetObjectCommand({
      Bucket: env.S3_BUCKET_NAME,
      Key: clip.s3Key,
      ...(opts?.download
        ? {
            ResponseContentDisposition: `attachment; filename="${filename}"`,
          }
        : {}),
    });

    const signedUrl = await getSignedUrl(s3Client, command, {
      expiresIn: 3600,
    });

    return { success: true, url: signedUrl };
  } catch (error) {
    return { success: false, error: "Failed to generate play URL." };
  }
}
