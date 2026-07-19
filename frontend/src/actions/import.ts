"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@clerk/nextjs/server";
import { inngest } from "~/inngest/client";
import { db } from "~/server/db";
import { normalizeClipMode, type ClipMode } from "~/schemas/clip-mode";

export async function importVideoFromUrl({
  url,
  displayName,
  clipMode,
}: {
  url: string;
  displayName?: string;
  clipMode?: ClipMode;
}): Promise<{ success: boolean; error?: string }> {
  const { userId } = await auth();
  if (!userId) return { success: false, error: "Unauthorized" };

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { success: false, error: "Invalid URL." };
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { success: false, error: "URL must use http or https." };
  }

  const uniqueId = crypto.randomUUID();
  const key = `test1/${uniqueId}.mp4`;

  const uploadedFileDbRecord = await db.uploadedFile.create({
    data: {
      userId: userId,
      s3Key: key,
      displayName:
        displayName ??
        `${parsedUrl.hostname}${parsedUrl.pathname}${parsedUrl.search}`,
      sourceUrl: url,
      clipMode: normalizeClipMode(clipMode),
      uploaded: true,
      status: "queued",
    },
    select: {
      id: true,
      userId: true,
    },
  });

  try {
    await inngest.send({
      name: "process-video-events",
      data: {
        uploadedFileId: uploadedFileDbRecord.id,
        userId: uploadedFileDbRecord.userId,
      },
    });
  } catch (error) {
    // Don't strand a 'queued' record that has no event behind it.
    await db.uploadedFile.delete({ where: { id: uploadedFileDbRecord.id } });
    console.error("importVideoFromUrl: inngest.send failed", error);
    return { success: false, error: "Failed to queue video for processing." };
  }

  revalidatePath("/dashboard");

  return { success: true };
}
