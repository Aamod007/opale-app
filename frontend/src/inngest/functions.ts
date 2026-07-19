import { env } from "~/env";
import { inngest } from "./client";
import { db } from "~/server/db";
import { NonRetriableError } from "inngest";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";

export const processVideo = inngest.createFunction(
  {
    id: "process-video",
    retries: 1,
    concurrency: {
      limit: 1,
      key: "event.data.userId",
    },
  },
  { event: "process-video-events" },
  async ({ event, step }) => {
    const { uploadedFileId } = event.data as {
      uploadedFileId: string;
      userId: string;
    };

    try {
      const { userId, credits, s3Key, sourceUrl, clipMode } = await step.run(
        "check-credits",
        async () => {
          const uploadedFile = await db.uploadedFile.findUniqueOrThrow({
            where: {
              id: uploadedFileId,
            },
            select: {
              user: {
                select: {
                  id: true,
                  credits: true,
                },
              },
              s3Key: true,
              sourceUrl: true,
              clipMode: true,
            },
          });

          return {
            userId: uploadedFile.user.id,
            credits: uploadedFile.user.credits,
            s3Key: uploadedFile.s3Key,
            sourceUrl: uploadedFile.sourceUrl,
            clipMode: uploadedFile.clipMode,
          };
        },
      );

      if (credits > 0) {
        // Atomically claim the file (queued/failed -> processing) so a
        // duplicate or replayed event can't re-process it, duplicate clips,
        // or double-charge credits. Step memoization keeps this working
        // across retries of the same run.
        const { claimed } = await step.run("claim-file", async () => {
          const res = await db.uploadedFile.updateMany({
            where: {
              id: uploadedFileId,
              status: { in: ["queued", "failed"] },
            },
            data: {
              status: "processing",
              errorMessage: null,
            },
          });
          return { claimed: res.count > 0 };
        });

        if (!claimed) {
          console.warn("process-video: file already claimed, skipping", {
            uploadedFileId,
          });
          return;
        }

        const response = await step.fetch(env.PROCESS_VIDEO_ENDPOINT, {
          method: "POST",
          body: JSON.stringify({
            s3_key: s3Key,
            source_url: sourceUrl ?? undefined,
            clip_mode: clipMode,
            max_clips: Math.min(credits, 5),
          }),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.PROCESS_VIDEO_ENDPOINT_AUTH}`,
          },
        });

        if (!response.ok) {
          let bodyText = "";
          try {
            bodyText = await response.text();
          } catch {
            // Body not readable; status alone will have to do.
          }
          // step.fetch memoizes this response, so a function-level retry
          // would replay the same failed response without re-calling the
          // backend — fail fast instead. The dashboard Retry button sends a
          // fresh event, which gets a genuinely fresh backend call.
          throw new NonRetriableError(
            `Backend processing failed with status ${response.status}${
              bodyText ? `: ${bodyText}` : ""
            }`,
          );
        }

        await step.run("create-clips-and-deduct-credits", async () => {
          // Upload keys look like test1/<uuid>.mp4 (URL imports never
          // actually upload to test1/; only the stem matters here). The
          // backend writes clips to test2/<uuid>_clip_N.mp4
          const videoName = s3Key.split("/").pop()!.replace(/\.[^.]+$/, "");

          const allKeys = await listS3ObjectsByPrefix(`test2/${videoName}_`);

          const clipKeys = allKeys.filter(
            (key): key is string => key !== undefined,
          );

          // Skip keys already recorded (e.g. an earlier attempt of this
          // run inserted them before failing) to avoid duplicate clips.
          const existing = await db.clip.findMany({
            where: { s3Key: { in: clipKeys } },
            select: { s3Key: true },
          });
          const existingKeys = new Set(existing.map((c) => c.s3Key));
          const newClipKeys = clipKeys.filter((k) => !existingKeys.has(k));

          if (newClipKeys.length > 0) {
            // Clip creation and credit deduction happen in one transaction:
            // if this step re-executes, newClipKeys is empty on the second
            // pass, so credits can never be decremented twice.
            await db.$transaction([
              db.clip.createMany({
                data: newClipKeys.map((clipKey) => ({
                  s3Key: clipKey,
                  uploadedFileId,
                  userId,
                })),
              }),
              db.user.update({
                where: { id: userId },
                data: {
                  credits: {
                    decrement: Math.min(credits, newClipKeys.length),
                  },
                },
              }),
            ]);
          }

          return { clipsFound: newClipKeys.length };
        });

        await step.run("set-status-processed", async () => {
          await db.uploadedFile.update({
            where: {
              id: uploadedFileId,
            },
            data: {
              status: "processed",
              errorMessage: null,
            },
          });
        });
      } else {
        await step.run("set-status-no-credits", async () => {
          await db.uploadedFile.update({
            where: {
              id: uploadedFileId,
            },
            data: {
              status: "no credits",
            },
          });
        });
      }
    } catch (error: unknown) {
      console.error("process-video failed", { uploadedFileId, error });
      // Best-effort with retries: a transient DB blip here would otherwise
      // strand the file in 'processing' forever. Don't let the status write
      // mask the original error if it throws.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await db.uploadedFile.update({
            where: {
              id: uploadedFileId,
            },
            data: {
              status: "failed",
              errorMessage: String(error).slice(0, 300),
            },
          });
          break;
        } catch (dbError) {
          console.error("process-video: failed to record error", {
            uploadedFileId,
            attempt,
            dbError,
          });
          if (attempt < 3) {
            await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
          }
        }
      }
      // Rethrow so Inngest sees the failure and retries:1 actually applies.
      throw error;
    }
  },
);

async function listS3ObjectsByPrefix(prefix: string) {
  const s3Client = new S3Client({
    region: env.AWS_REGION,
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    },
  });

  const listCommand = new ListObjectsV2Command({
    Bucket: env.S3_BUCKET_NAME,
    Prefix: prefix,
  });

  const response = await s3Client.send(listCommand);
  return response.Contents?.map((item) => item.Key).filter(Boolean) ?? [];
}
