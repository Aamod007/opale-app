"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@clerk/nextjs/server";
import { inngest } from "~/inngest/client";
import { db } from "~/server/db";

export async function importVideoFromUrl({
  url,
  displayName,
}: {
  url: string;
  displayName?: string;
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
      displayName: displayName ?? `${parsedUrl.hostname}${parsedUrl.pathname}`,
      sourceUrl: url,
      uploaded: true,
      status: "queued",
    },
    select: {
      id: true,
      userId: true,
    },
  });

  await inngest.send({
    name: "process-video-events",
    data: {
      uploadedFileId: uploadedFileDbRecord.id,
      userId: uploadedFileDbRecord.userId,
    },
  });

  revalidatePath("/dashboard");

  return { success: true };
}
