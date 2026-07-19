"use client";

import Dropzone, { type DropzoneState } from "shadcn-dropzone";
import type { Clip } from "@prisma/client";
import Link from "next/link";
import { Button } from "./ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { Loader2, UploadCloud } from "lucide-react";
import { useState, useTransition } from "react";
import { generateUploadUrl } from "~/actions/s3";
import {
  CLIP_MODES,
  DEFAULT_CLIP_MODE,
  type ClipMode,
} from "~/schemas/clip-mode";
import { toast } from "sonner";
import { processVideo, retryProcessing } from "~/actions/generation";
import { importVideoFromUrl } from "~/actions/import";
import { Input } from "./ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Badge } from "./ui/badge";
import { useRouter } from "next/navigation";
import { ClipDisplay } from "./clip-display";

const clipModeLabels: Record<ClipMode, string> = {
  balanced: "Balanced",
  question: "Questions & Answers",
  story: "Stories",
};

export function DashboardClient({
  uploadedFiles,
  clips,
}: {
  uploadedFiles: {
    id: string;
    s3Key: string;
    filename: string;
    status: string;
    errorMessage: string | null;
    clipsCount: number;
    createdAt: Date;
  }[];
  clips: Clip[];
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [clipMode, setClipMode] = useState<ClipMode>(DEFAULT_CLIP_MODE);
  const [importUrl, setImportUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [refreshing, startRefreshTransition] = useTransition();
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const router = useRouter();

  const handleRefresh = () => {
    // useTransition tracks the actual refresh, so the spinner ends when the
    // new server data has rendered rather than on an arbitrary timer.
    startRefreshTransition(() => {
      router.refresh();
    });
  };

  const handleRetry = async (uploadedFileId: string) => {
    setRetryingId(uploadedFileId);

    try {
      const { success, error } = await retryProcessing(uploadedFileId);

      if (!success) throw new Error(error ?? "Failed to retry processing");

      toast.success("Retry queued", {
        description: "Your video has been requeued for processing.",
      });

      router.refresh();
    } catch (error) {
      toast.error("Retry failed", {
        description:
          error instanceof Error
            ? error.message
            : "There was a problem retrying. Please try again.",
      });
    } finally {
      setRetryingId(null);
    }
  };

  const handleDrop = (acceptedFiles: File[]) => {
    setFiles(acceptedFiles);
  };

  const handleUpload = async () => {
    if (files.length === 0) return;

    const file = files[0]!;
    setUploading(true);

    try {
      const { success, signedUrl, uploadedFileId } = await generateUploadUrl({
        filename: file.name,
        contentType: file.type,
        clipMode,
      });

      if (!success) throw new Error("Failed to get upload URL");

      const uploadResponse = await fetch(signedUrl, {
        method: "PUT",
        body: file,
        headers: {
          "Content-Type": file.type,
        },
      });

      if (!uploadResponse.ok)
        throw new Error(`Upload failed with status: ${uploadResponse.status}`);

      try {
        await processVideo(uploadedFileId);
      } catch {
        // The file itself uploaded fine — queuing failed. It's marked
        // 'failed' server-side, so the Retry button will work.
        toast.error("Upload succeeded but queuing failed", {
          description:
            "Your video was uploaded but couldn't be queued. Use Retry in the queue below.",
        });
        setFiles([]);
        router.refresh();
        return;
      }

      setFiles([]);

      toast.success("Video uploaded successfully", {
        description:
          "Your video has been scheduled for processing. Check the status below.",
        duration: 5000,
      });

      router.refresh();
    } catch (error) {
      toast.error("Upload failed", {
        description:
          "There was a problem uploading your video. Please try again.",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleImport = async () => {
    if (!importUrl.trim()) return;

    setImporting(true);

    try {
      const { success, error } = await importVideoFromUrl({
        url: importUrl.trim(),
        clipMode,
      });

      if (!success) throw new Error(error ?? "Failed to import video");

      setImportUrl("");

      toast.success("Video import started", {
        description:
          "Your video has been scheduled for processing. Check the status below.",
        duration: 5000,
      });

      router.refresh();
    } catch (error) {
      toast.error("Import failed", {
        description:
          error instanceof Error
            ? error.message
            : "There was a problem importing your video. Please try again.",
      });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-5xl flex-col space-y-6 px-4 py-8">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Opale
          </h1>
          <p className="text-muted-foreground">
            Upload your podcast and get AI-generated clips instantly
          </p>
        </div>
        <Link href="/dashboard/billing">
          <Button>Buy Credits</Button>
        </Link>
      </div>

      <Tabs defaultValue="upload">
        <TabsList>
          <TabsTrigger value="upload">Upload</TabsTrigger>
          <TabsTrigger value="my-clips">My Clips</TabsTrigger>
        </TabsList>

        <TabsContent value="upload">
          <Card>
            <CardHeader>
              <CardTitle>Upload Podcast</CardTitle>
              <CardDescription>
                Upload your audio or video file to generate clips
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="mb-6 space-y-2">
                <p className="text-sm font-medium">Clip finding mode</p>
                <div className="flex gap-2">
                  {CLIP_MODES.map((mode) => (
                    <Button
                      key={mode}
                      variant={clipMode === mode ? "default" : "outline"}
                      size="sm"
                      disabled={uploading || importing}
                      onClick={() => setClipMode(mode)}
                    >
                      {clipModeLabels[mode]}
                    </Button>
                  ))}
                </div>
                <p className="text-muted-foreground text-sm">
                  Balanced picks the best overall moments, Questions &amp;
                  Answers focuses on Q&amp;A exchanges, and Stories favors
                  complete emotional narratives.
                </p>
              </div>

              <Dropzone
                onDrop={handleDrop}
                accept={{ "video/mp4": [".mp4"] }}
                maxSize={500 * 1024 * 1024}
                disabled={uploading}
                maxFiles={1}
              >
                {(dropzone: DropzoneState) => (
                  <>
                    <div className="flex flex-col items-center justify-center space-y-4 rounded-lg p-10 text-center">
                      <UploadCloud className="text-muted-foreground h-12 w-12" />
                      <p className="font-medium">Drag and drop your file</p>
                      <p className="text-muted-foreground text-sm">
                        or click to browse (MP4 up to 500MB)
                      </p>
                      <Button
                        className="cursor-pointer"
                        variant="default"
                        size="sm"
                        disabled={uploading}
                      >
                        Select File
                      </Button>
                    </div>
                  </>
                )}
              </Dropzone>

              <div className="mt-2 flex items-start justify-between">
                <div>
                  {files.length > 0 && (
                    <div className="space-y-1 text-sm">
                      <p className="font-medium">Selected file:</p>
                      {files.map((file) => (
                        <p key={file.name} className="text-muted-foreground">
                          {file.name}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
                <Button
                  disabled={files.length === 0 || uploading}
                  onClick={handleUpload}
                >
                  {uploading ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Uploading...
                    </>
                  ) : (
                    "Upload and Generate Clips"
                  )}
                </Button>
              </div>

              <div className="mt-6 border-t pt-6">
                <div className="space-y-1 text-sm">
                  <p className="font-medium">Or import from a URL</p>
                  <p className="text-muted-foreground">
                    Paste a link to an online video (e.g. YouTube) and
                    we&apos;ll fetch it for you
                  </p>
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <Input
                    type="url"
                    placeholder="https://www.youtube.com/watch?v=..."
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                    disabled={importing}
                  />
                  <Button
                    disabled={importUrl.trim().length === 0 || importing}
                    onClick={handleImport}
                  >
                    {importing ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Importing...
                      </>
                    ) : (
                      "Import & Generate Clips"
                    )}
                  </Button>
                </div>
              </div>

              {uploadedFiles.length > 0 && (
                <div className="pt-6">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-md mb-2 font-medium">Queue status</h3>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleRefresh}
                      disabled={refreshing}
                    >
                      {refreshing && (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      )}
                      Refresh
                    </Button>
                  </div>
                  <div className="max-h-[300px] overflow-auto rounded-md border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>File</TableHead>
                          <TableHead>Uploaded</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Clips created</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {uploadedFiles.map((item) => (
                          <TableRow key={item.id}>
                            <TableCell className="max-w-xs truncate font-medium">
                              {item.filename}
                            </TableCell>
                            <TableCell
                              className="text-muted-foreground text-sm"
                              suppressHydrationWarning
                            >
                              {new Date(item.createdAt).toLocaleDateString(
                                "en-US",
                              )}
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                {item.status === "queued" && (
                                  <Badge variant="outline">Queued</Badge>
                                )}
                                {item.status === "processing" && (
                                  <Badge variant="outline">Processing</Badge>
                                )}
                                {item.status === "processed" && (
                                  <Badge variant="outline">Processed</Badge>
                                )}
                                {item.status === "no credits" && (
                                  <Badge variant="destructive">
                                    No credits
                                  </Badge>
                                )}
                                {item.status === "failed" && (
                                  <Badge
                                    variant="destructive"
                                    title={item.errorMessage ?? undefined}
                                  >
                                    Failed
                                  </Badge>
                                )}
                                {(item.status === "failed" ||
                                  item.status === "no credits") && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={retryingId === item.id}
                                    onClick={() => handleRetry(item.id)}
                                  >
                                    {retryingId === item.id && (
                                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                    )}
                                    Retry
                                  </Button>
                                )}
                              </div>
                            </TableCell>
                            <TableCell>
                              {item.clipsCount > 0 ? (
                                <span>
                                  {item.clipsCount} clip
                                  {item.clipsCount !== 1 ? "s" : ""}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">
                                  No clips yet
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="my-clips">
          <Card>
            <CardHeader>
              <CardTitle>My Clips</CardTitle>
              <CardDescription>
                View and manage your generated clips here. Processing may take a
                few minutes.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ClipDisplay clips={clips} />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
