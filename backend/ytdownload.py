from pytubefix import YouTube
from pytubefix.cli import on_progress
import os

url = "https://www.youtube.com/watch?v=SOG0GmKts_I"

yt = YouTube(url, on_progress_callback=on_progress)
print(yt.title)

video_stream = yt.streams.get_highest_resolution()
video_path = video_stream.download(filename="test_video.mp4")

print(f"Downloaded video with audio to {video_path}")