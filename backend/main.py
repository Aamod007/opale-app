import glob
import json
import pathlib
import pickle
import re
import secrets
import shutil
import subprocess
import time
import uuid
from typing import Optional
from urllib.parse import urlparse
import boto3
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import modal
from pydantic import BaseModel
import os

try:
    import cv2
    import ffmpegcv
    import numpy as np
    from google import genai
    from google.genai import errors as genai_errors
    import pysubs2
    from tqdm import tqdm
    import whisperx
    import yt_dlp
except (ImportError, RuntimeError):
    pass


class ProcessVideoRequest(BaseModel):
    s3_key: str
    source_url: Optional[str] = None
    clip_mode: Optional[str] = "balanced"
    max_clips: Optional[int] = None


image = (modal.Image.from_registry(
    "nvidia/cuda:12.4.0-devel-ubuntu22.04", add_python="3.11")
    .apt_install(["ffmpeg", "libgl1-mesa-glx", "wget", "curl", "unzip", "git", "libcudnn8", "libcudnn8-dev", "build-essential", "clang", "pkg-config", "libavformat-dev", "libavcodec-dev", "libavdevice-dev", "libavutil-dev", "libswscale-dev", "libswresample-dev", "libavfilter-dev"])
    .pip_install_from_requirements("requirements.txt")
    .pip_install("yt-dlp", "bgutil-ytdlp-pot-provider")
    .run_commands(["curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh"])
    # Node.js + bgutil PO token provider server: generates YouTube "proof of
    # origin" tokens so downloads from datacenter IPs pass the bot check
    .run_commands([
        "curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y nodejs",
        "git clone --single-branch --depth 1 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /bgutil",
        "cd /bgutil/server && npm ci && npx tsc",
    ])
    .run_commands(["mkdir -p /usr/share/fonts/truetype/custom",
                   "wget -O /usr/share/fonts/truetype/custom/Anton-Regular.ttf https://github.com/google/fonts/raw/main/ofl/anton/Anton-Regular.ttf",
                   "fc-cache -f -v"])
    .add_local_dir("asd", "/asd", copy=True)
    .run_commands(["wget -O /asd/model/faceDetector/s3fd/sfd_face.pth https://www.robots.ox.ac.uk/~vgg/software/lipsync/data/sfd_face.pth"]))

app = modal.App("ai-podcast-clipper", image=image)

volume = modal.Volume.from_name(
    "ai-podcast-clipper-model-cache", create_if_missing=True
)

mount_path = "/root/.cache/torch"

auth_scheme = HTTPBearer()


def run_ffmpeg(command: str, description: str):
    """Run an ffmpeg command, surfacing stderr in logs and errors on failure."""
    result = subprocess.run(command, shell=True,
                            capture_output=True, text=True)
    if result.returncode != 0:
        print(f"ffmpeg failed ({description}), stderr: {result.stderr[-3000:]}")
        raise RuntimeError(
            f"ffmpeg failed ({description}) with code {result.returncode}: "
            f"{result.stderr[-500:]}")
    return result


def parse_clip_moments(raw: Optional[str]) -> list:
    """Parse Gemini's moments response into a list of {start, end} dicts.

    Tolerates None (safety-blocked / empty responses), markdown fences, and
    surrounding prose. Returns [] instead of raising on unparseable output.
    """
    if not raw:
        print("Error: Gemini returned no text for identified moments")
        return []

    cleaned = raw.strip()
    # Strip a markdown fence (```json or bare ```) if present
    if cleaned.startswith("```"):
        cleaned = cleaned.split("\n", 1)[-1] if "\n" in cleaned else ""
    if cleaned.endswith("```"):
        cleaned = cleaned[:-3]
    cleaned = cleaned.strip()

    # Fall back to the first [...] block if there is surrounding prose
    if not cleaned.startswith("["):
        list_start = cleaned.find("[")
        list_end = cleaned.rfind("]")
        if list_start == -1 or list_end <= list_start:
            print("Error: No JSON list found in identified moments response")
            return []
        cleaned = cleaned[list_start:list_end + 1]

    try:
        moments = json.loads(cleaned)
    except json.JSONDecodeError as e:
        print(f"Error: Failed to parse identified moments JSON: {e}")
        return []

    if not isinstance(moments, list):
        print("Error: Identified moments is not a list")
        return []
    return moments


def create_vertical_video(tracks, scores, pyframes_path, pyavi_path, audio_path, output_path, framerate=25):
    target_width = 1080
    target_height = 1920

    flist = glob.glob(os.path.join(pyframes_path, "*.jpg"))
    flist.sort()

    faces = [[] for _ in range(len(flist))]

    for tidx, track in enumerate(tracks):
        score_array = scores[tidx]
        for fidx, frame in enumerate(track["track"]["frame"].tolist()):
            slice_start = max(fidx - 30, 0)
            slice_end = min(fidx + 30, len(score_array))
            score_slice = score_array[slice_start:slice_end]
            avg_score = float(np.mean(score_slice)
                              if len(score_slice) > 0 else 0)

            faces[frame].append(
                {'track': tidx, 'score': avg_score, 's': track['proc_track']["s"][fidx], 'x': track['proc_track']["x"][fidx], 'y': track['proc_track']["y"][fidx]})

    temp_video_path = os.path.join(pyavi_path, "video_only.mp4")

    vout = None
    for fidx, fname in tqdm(enumerate(flist), total=len(flist), desc="Creating vertical video"):
        img = cv2.imread(fname)
        if img is None:
            continue

        current_faces = faces[fidx]

        max_score_face = max(
            current_faces, key=lambda face: face['score']) if current_faces else None

        if max_score_face and max_score_face['score'] < 0:
            max_score_face = None

        if vout is None:
            vout = ffmpegcv.VideoWriterNV(
                file=temp_video_path,
                codec=None,
                fps=framerate,
                resize=(target_width, target_height)
            )

        if max_score_face:
            mode = "crop"
        else:
            mode = "resize"

        if mode == "resize":
            scale = target_width / img.shape[1]
            resized_height = int(img.shape[0] * scale)
            resized_image = cv2.resize(
                img, (target_width, resized_height), interpolation=cv2.INTER_AREA)

            if resized_height >= target_height:
                # Input is taller than 9:16 — center-crop vertically instead of
                # compositing onto a blurred background (center_y would go negative)
                crop_y = (resized_height - target_height) // 2
                vout.write(
                    resized_image[crop_y:crop_y + target_height, :])
                continue

            scale_for_bg = max(
                target_width / img.shape[1], target_height / img.shape[0])
            bg_width = int(img.shape[1] * scale_for_bg)
            bg_heigth = int(img.shape[0] * scale_for_bg)

            blurred_background = cv2.resize(img, (bg_width, bg_heigth))
            blurred_background = cv2.GaussianBlur(
                blurred_background, (121, 121), 0)

            crop_x = (bg_width - target_width) // 2
            crop_y = (bg_heigth - target_height) // 2
            blurred_background = blurred_background[crop_y:crop_y +
                                                    target_height, crop_x:crop_x + target_width]

            center_y = (target_height - resized_height) // 2
            blurred_background[center_y:center_y +
                               resized_height, :] = resized_image

            vout.write(blurred_background)

        elif mode == "crop":
            scale = target_height / img.shape[0]
            resized_image = cv2.resize(
                img, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
            frame_width = resized_image.shape[1]

            center_x = int(
                max_score_face["x"] * scale if max_score_face else frame_width // 2)
            top_x = max(min(center_x - target_width // 2,
                        frame_width - target_width), 0)

            image_cropped = resized_image[0:target_height,
                                          top_x:top_x + target_width]

            vout.write(image_cropped)

    if vout:
        vout.release()

    ffmpeg_command = (f"ffmpeg -y -i {temp_video_path} -i {audio_path} "
                      f"-c:v h264 -preset fast -crf 18 -c:a aac -b:a 192k "
                      f"{output_path}")
    subprocess.run(ffmpeg_command, shell=True, check=True, text=True)


def create_subtitles_with_ffmpeg(transcript_segments: list, clip_start: float, clip_end: float, clip_video_path: str, output_path: str, max_words: int = 5):
    temp_dir = os.path.dirname(output_path)
    subtitle_path = os.path.join(temp_dir, "temp_subtitles.ass")

    clip_segments = [segment for segment in transcript_segments
                     if segment.get("start") is not None
                     and segment.get("end") is not None
                     and segment.get("end") > clip_start
                     and segment.get("start") < clip_end
                     ]

    subtitles = []
    current_words = []
    current_start = None
    current_end = None

    for segment in clip_segments:
        word = segment.get("word", "").strip()
        seg_start = segment.get("start")
        seg_end = segment.get("end")

        if not word or seg_start is None or seg_end is None:
            continue

        start_rel = max(0.0, seg_start - clip_start)
        end_rel = max(0.0, seg_end - clip_start)

        if end_rel <= 0:
            continue

        if not current_words:
            current_start = start_rel
            current_end = end_rel
            current_words = [word]
        elif len(current_words) >= max_words:
            subtitles.append(
                (current_start, current_end, ' '.join(current_words)))
            current_words = [word]
            current_start = start_rel
            current_end = end_rel
        else:
            current_words.append(word)
            current_end = end_rel

    if current_words:
        subtitles.append(
            (current_start, current_end, ' '.join(current_words)))

    subs = pysubs2.SSAFile()

    subs.info["WrapStyle"] = 0
    subs.info["ScaledBorderAndShadow"] = "yes"
    subs.info["PlayResX"] = 1080
    subs.info["PlayResY"] = 1920
    subs.info["ScriptType"] = "v4.00+"

    style_name = "Default"
    new_style = pysubs2.SSAStyle()
    new_style.fontname = "Anton"
    new_style.fontsize = 140
    new_style.primarycolor = pysubs2.Color(255, 255, 255)
    new_style.outline = 2.0
    new_style.shadow = 2.0
    new_style.shadowcolor = pysubs2.Color(0, 0, 0, 128)
    new_style.alignment = 2
    new_style.marginl = 50
    new_style.marginr = 50
    new_style.marginv = 50
    new_style.spacing = 0.0

    subs.styles[style_name] = new_style

    for i, (start, end, text) in enumerate(subtitles):
        start_time = pysubs2.make_time(s=start)
        end_time = pysubs2.make_time(s=end)
        line = pysubs2.SSAEvent(
            start=start_time, end=end_time, text=text, style=style_name)
        subs.events.append(line)

    subs.save(subtitle_path)

    ffmpeg_cmd = (f"ffmpeg -y -i {clip_video_path} -vf \"ass={subtitle_path}\" "
                  f"-c:v h264 -preset fast -crf 18 {output_path}")

    subprocess.run(ffmpeg_cmd, shell=True, check=True)


def process_clip(base_dir: str, original_video_path: str, s3_key: str, start_time: float, end_time: float, clip_index: int, transcript_segments: list):
    clip_name = f"clip_{clip_index}"
    video_name = pathlib.Path(s3_key).stem
    output_s3_key = f"test2/{video_name}_{clip_name}.mp4"
    print(f"Output S3 key: {output_s3_key}")

    clip_dir = base_dir / clip_name
    clip_dir.mkdir(parents=True, exist_ok=True)

    clip_segment_path = clip_dir / f"{clip_name}_segment.mp4"
    vertical_mp4_path = clip_dir / "pyavi" / "video_out_vertical.mp4"
    subtitle_output_path = clip_dir / "pyavi" / "video_with_subtitles.mp4"

    (clip_dir / "pywork").mkdir(exist_ok=True)
    pyframes_path = clip_dir / "pyframes"
    pyavi_path = clip_dir / "pyavi"
    audio_path = clip_dir / "pyavi" / "audio.wav"

    pyframes_path.mkdir(exist_ok=True)
    pyavi_path.mkdir(exist_ok=True)

    duration = end_time - start_time
    cut_command = (f"ffmpeg -i {original_video_path} -ss {start_time} -t {duration} "
                   f"{clip_segment_path}")
    run_ffmpeg(cut_command, f"cutting clip {clip_index} segment")

    extract_cmd = f"ffmpeg -i {clip_segment_path} -vn -acodec pcm_s16le -ar 16000 -ac 1 {audio_path}"
    run_ffmpeg(extract_cmd, f"extracting audio for clip {clip_index}")

    shutil.copy(clip_segment_path, base_dir / f"{clip_name}.mp4")

    columbia_command = (f"python Columbia_test.py --videoName {clip_name} "
                        f"--videoFolder {str(base_dir)} "
                        f"--pretrainModel weight/finetuning_TalkSet.model")

    columbia_start_time = time.time()
    columbia_result = subprocess.run(
        columbia_command, cwd="/asd", shell=True, capture_output=True, text=True)
    if columbia_result.returncode != 0:
        print(f"Columbia stdout: {columbia_result.stdout[-3000:]}")
        print(f"Columbia stderr: {columbia_result.stderr[-3000:]}")
        raise RuntimeError(
            f"Columbia_test.py failed with code {columbia_result.returncode}")
    columbia_end_time = time.time()
    print(
        f"Clip {clip_index} Columbia processing time: {columbia_end_time - columbia_start_time:.2f} seconds")

    tracks_path = clip_dir / "pywork" / "tracks.pckl"
    scores_path = clip_dir / "pywork" / "scores.pckl"
    if not tracks_path.exists() or not scores_path.exists():
        raise FileNotFoundError("Tracks or scores not found for clip")

    with open(tracks_path, "rb") as f:
        tracks = pickle.load(f)

    with open(scores_path, "rb") as f:
        scores = pickle.load(f)

    cvv_start_time = time.time()
    create_vertical_video(
        tracks, scores, pyframes_path, pyavi_path, audio_path, vertical_mp4_path
    )
    cvv_end_time = time.time()
    print(
        f"Clip {clip_index} vertical video creation time: {cvv_end_time - cvv_start_time:.2f} seconds")

    create_subtitles_with_ffmpeg(transcript_segments, start_time,
                                 end_time, vertical_mp4_path, subtitle_output_path, max_words=5)

    s3_client = boto3.client("s3")
    s3_client.upload_file(
        subtitle_output_path, os.environ["S3_BUCKET_NAME"], output_s3_key)


@app.cls(gpu="T4", timeout=3600, retries=0, scaledown_window=20, secrets=[modal.Secret.from_name("ai-podcast-clipper"), modal.Secret.from_name("ai-podcast-clipper-bucket")], volumes={mount_path: volume})
class AiPodcastClipper:
    @modal.enter()
    def load_model(self):
        print("Loading models")

        self.whisperx_model = whisperx.load_model(
            "large-v2", device="cuda", compute_type="float16")

        self.alignment_model, self.metadata = whisperx.load_align_model(
            language_code="en",
            device="cuda"
        )

        print("Transcription models loaded...")

        print("Creating gemini client...")
        self.gemini_client = genai.Client(api_key=os.environ["GEMINI_API_KEY"])
        print("Created gemini client...")

        # Start the bgutil PO token provider server (port 4416); the yt-dlp
        # plugin auto-discovers it and attaches tokens to YouTube requests
        print("Starting bgutil PO token provider...")
        self.pot_provider = subprocess.Popen(
            ["node", "build/main.js"], cwd="/bgutil/server")
        print("Started bgutil PO token provider...")

    def transcribe_video(self, base_dir: str, video_path: str) -> str:
        audio_path = base_dir / "audio.wav"
        extract_cmd = f"ffmpeg -i {video_path} -vn -acodec pcm_s16le -ar 16000 -ac 1 {audio_path}"
        run_ffmpeg(extract_cmd,
                   "extracting audio for transcription (does the input have an audio stream?)")

        print("Starting transcription with WhisperX...")
        start_time = time.time()

        audio = whisperx.load_audio(str(audio_path))
        result = self.whisperx_model.transcribe(audio, batch_size=16)

        # Use an alignment model matching the detected language; the English
        # one is preloaded, others are loaded on demand.
        detected_language = result.get("language", "en")
        if detected_language == "en":
            align_model, align_metadata = self.alignment_model, self.metadata
        else:
            print(f"Detected language '{detected_language}', loading alignment model")
            align_model, align_metadata = whisperx.load_align_model(
                language_code=detected_language, device="cuda")

        result = whisperx.align(
            result["segments"],
            align_model,
            align_metadata,
            audio,
            device="cuda",
            return_char_alignments=False
        )

        duration = time.time() - start_time
        print("Transcription and alignment took " + str(duration) + " seconds")

        segments = []

        if "word_segments" in result:
            for word_segment in result["word_segments"]:
                segments.append({
                    "start": word_segment.get("start"),
                    "end": word_segment.get("end"),
                    "word": word_segment.get("word", ""),
                })

        return json.dumps(segments)

    def identify_moments(self, transcript: dict, clip_mode: str = "balanced"):
        criteria_by_mode = {
            "balanced": """1. Question-and-answer exchanges or complete stories. Begin the clip with the question or story setup and conclude with the answer or payoff. A few sentences of lead-in for context are acceptable.
    2. Hot takes and controversy: bold opinions, disagreements, or contrarian statements likely to spark debate.
    3. Emotional and personal stories: vulnerable moments, struggles, wins, or emotional peaks.
    4. Surprising facts and insights: counterintuitive claims, "aha" moments, or striking statistics.""",
            "question": """1. Question-and-answer exchanges. Begin the clip with the question and conclude with the complete answer. A few sentences of lead-in for context are acceptable.
    2. Interviewer prompts and responses: moments where the host prompts the guest and the guest gives a complete, engaging response.""",
            "story": """1. Complete stories: begin with the setup, build through the tension, and conclude with the payoff or resolution.
    2. Emotional narratives: vulnerable moments, struggles, wins, or emotional peaks told as a narrative.""",
        }
        criteria = criteria_by_mode[clip_mode]
        prompt = """
    This is a podcast video transcript consisting of word, along with each words's start and end time. I am looking to create clips between a minimum of 30 and maximum of 60 seconds long. The clip should never exceed 60 seconds.

    Your task is to find and extract the most viral, engaging moments from the transcript. A moment qualifies if it matches ANY of the following:
    """ + criteria + """

    Each clip must be self-contained and fully understandable on its own, without the surrounding context. Prioritize the strongest and most engaging moments, since only the first few clips will be used.

    Please adhere to the following rules:
    - Ensure that clips do not overlap with one another.
    - Start and end timestamps of the clips should align perfectly with the sentence boundaries in the transcript.
    - Only use the start and end timestamps provided in the input. modifying timestamps is not allowed.
    - Format the output as a list of JSON objects, each representing a clip with 'start' and 'end' timestamps: [{"start": seconds, "end": seconds}, ...clip2, clip3]. The output should always be readable by the python json.loads function.
    - Clips must be 30-60 seconds; prefer longer clips in the 40-60 second range where possible, and include as much relevant context as viable.

    Avoid including:
    - Moments of greeting, thanking, or saying goodbye.

    If there are no valid clips to extract, the output should be an empty list [], in JSON format. Also readable by json.loads() in Python.

    The transcript is as follows:\n\n""" + str(transcript)

        # Transcription (the expensive GPU step) is already done by the time
        # we get here, so ride out transient Gemini overload/rate-limit
        # errors with backoff instead of failing the whole run. Fall back to
        # an alternate model if the primary stays overloaded.
        models_to_try = ["gemini-3.5-flash", "gemini-2.5-flash"]
        retryable_codes = (429, 500, 503, 504)
        backoffs = [10, 20, 40]
        last_error = None
        for model in models_to_try:
            for attempt, wait in enumerate([*backoffs, None]):
                try:
                    response = self.gemini_client.models.generate_content(
                        model=model, contents=prompt)
                    print(f"Identified moments response: {response.text}")
                    return response.text
                except genai_errors.APIError as e:
                    last_error = e
                    if e.code not in retryable_codes:
                        raise
                    if wait is None:
                        print(
                            f"Gemini {e.code} on {model}: giving up on this model")
                        break
                    print(
                        f"Gemini {e.code} on {model} (attempt {attempt + 1}), retrying in {wait}s")
                    time.sleep(wait)
        raise last_error

    @modal.fastapi_endpoint(method="POST")
    def process_video(self, request: ProcessVideoRequest, token: HTTPAuthorizationCredentials = Depends(auth_scheme)):
        s3_key = request.s3_key

        if not secrets.compare_digest(token.credentials, os.environ["AUTH_TOKEN"]):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED,
                                detail="Incorrect bearer token", headers={"WWW-Authenticate": "Bearer"})

        # Keys are server-generated (<folder>/<uuid>.<ext>); reject anything
        # else so the shared token can't be used to pull arbitrary bucket
        # objects or produce weird output key names.
        if not re.fullmatch(r"[A-Za-z0-9_\-]+/[A-Za-z0-9_\-]+\.[A-Za-z0-9]+", s3_key):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                                detail="Invalid s3_key format")

        run_id = str(uuid.uuid4())
        base_dir = pathlib.Path("/tmp") / run_id
        base_dir.mkdir(parents=True, exist_ok=True)

        try:
            # Download video file
            video_path = base_dir / "input.mp4"
            if request.source_url:
                parsed_url = urlparse(request.source_url)
                if parsed_url.scheme not in ("http", "https"):
                    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                                        detail="source_url must be an http or https URL")

                print(f"Downloading video from URL: {request.source_url}")
                ydl_opts = {
                    "format": "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/best",
                    "merge_output_format": "mp4",
                    "outtmpl": str(video_path),
                    "quiet": True,
                    # A playlist URL would burn the whole 15-min container
                    # timeout downloading videos we never process.
                    "noplaylist": True,
                    "playlist_items": "1",
                    # Disable the generic extractor: it will happily fetch
                    # arbitrary http(s) URLs from inside this container
                    # (internal services, cloud metadata endpoints). Real
                    # video sites all have dedicated extractors.
                    "allowed_extractors": ["default", "-generic"],
                }
                try:
                    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                        ydl.download([request.source_url])
                except Exception as e:
                    print(f"Failed to download video from URL: {e}")
                    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                                        detail=f"Failed to download video from source_url: {e}")
            else:
                s3_client = boto3.client("s3")
                s3_client.download_file(
                    os.environ["S3_BUCKET_NAME"], s3_key, str(video_path))

            # 1. Transcription
            transcript_segments_json = self.transcribe_video(base_dir, video_path)
            transcript_segments = json.loads(transcript_segments_json)

            # 2. Identify moments for clips
            clip_mode = request.clip_mode if request.clip_mode in ("balanced", "question", "story") else "balanced"
            print(f"Identifying clip moments (mode: {clip_mode})")
            identified_moments_raw = self.identify_moments(
                transcript_segments, clip_mode)

            clip_moments = parse_clip_moments(identified_moments_raw)

            print(clip_moments)

            # 3. Process clips
            limit = min(5, request.max_clips) if isinstance(
                request.max_clips, int) and request.max_clips > 0 else 5
            print(f"Clip limit: {limit}")
            for index, moment in enumerate(clip_moments[:limit]):
                start = moment.get("start") if isinstance(moment, dict) else None
                end = moment.get("end") if isinstance(moment, dict) else None
                if not isinstance(start, (int, float)) or not isinstance(end, (int, float)) or end <= start:
                    print(f"Skipping clip {index}: invalid start/end {moment!r}")
                    continue
                print("Processing clip" + str(index) + " from " +
                      str(start) + " to " + str(end))
                process_clip(base_dir, video_path, s3_key,
                             start, end, index, transcript_segments)
        finally:
            if base_dir.exists():
                print(f"Cleaning up temp dir after {base_dir}")
                shutil.rmtree(base_dir, ignore_errors=True)


@app.local_entrypoint()
def main():
    import requests
    from dotenv import load_dotenv
    load_dotenv()

    ai_podcast_clipper = AiPodcastClipper()

    url = ai_podcast_clipper.process_video.get_web_url()

    payload = {
        "s3_key": "test2/mi630min.mp4"
    }

    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {os.environ['AUTH_TOKEN']}"
    }

    response = requests.post(url, json=payload,
                             headers=headers)
    response.raise_for_status()
    result = response.json()
    print(result)
