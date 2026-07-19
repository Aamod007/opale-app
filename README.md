# Opale

**Turn long-form podcasts into viral, subtitled short clips — automatically.**

Opale is an AI-powered SaaS that takes a full podcast episode and produces ready-to-post
vertical clips: it finds the most engaging moments, crops to the active speaker, and burns
in word-level subtitles.

## How it works

```
Upload (S3 presigned URL)
   └─> Inngest background job (credit check, status tracking)
         └─> Modal GPU backend (FastAPI endpoint, NVIDIA T4)
               ├─ WhisperX      — word-level transcription
               ├─ Gemini        — identifies viral Q&A / story moments (30–60s)
               ├─ LR-ASD        — active speaker detection
               ├─ OpenCV/FFmpeg — 9:16 vertical crop centered on speaker
               └─ FFmpeg + ASS  — burned-in animated subtitles
         └─> Clips uploaded to S3, shown in dashboard
```

## Repository layout

```
frontend/   Next.js 15 app (T3 stack)
├── src/
│   ├── actions/     Server actions (S3 presign, Razorpay checkout, clip generation)
│   ├── app/         App Router pages (landing, dashboard, billing, auth)
│   ├── components/  UI (shadcn/ui) + dashboard client
│   ├── inngest/     Background job: process-video queue with credit handling
│   └── server/      Prisma client, user helpers
└── prisma/          Schema: User, UploadedFile, Clip, RazorpayPayment

backend/    Python GPU pipeline, deployed on Modal
├── main.py          FastAPI endpoint + full clip pipeline
├── asd/             LR-ASD active speaker detection (vendored)
└── requirements.txt
```

## Tech stack

| Layer | Tech |
|---|---|
| Frontend | Next.js 15, React 19, Tailwind 4, shadcn/ui |
| Auth | Clerk |
| Database | PostgreSQL (Neon) + Prisma |
| Queue | Inngest |
| Payments | Razorpay (credit packs) |
| Storage | AWS S3 |
| GPU backend | Modal (T4), FastAPI, WhisperX, Gemini, LR-ASD, FFmpeg |

## Getting started

### Prerequisites

- Node 20+, Python 3.11+
- Accounts: [Clerk](https://clerk.com), [Neon](https://neon.tech) (or any Postgres),
  [AWS](https://aws.amazon.com) (S3), [Razorpay](https://razorpay.com),
  [Modal](https://modal.com), [Google AI Studio](https://aistudio.google.com) (Gemini key),
  [Inngest](https://inngest.com)

### 1. Backend (Modal)

```bash
cd backend
python -m venv venv && venv/Scripts/activate   # Windows; use venv/bin/activate on macOS/Linux
pip install modal
modal setup
```

Create two Modal secrets:

- `ai-podcast-clipper` — `AUTH_TOKEN` (any random string; frontend sends it as bearer token), `GEMINI_API_KEY`
- `ai-podcast-clipper-bucket` — `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `S3_BUCKET_NAME`

Deploy:

```bash
modal deploy main.py
```

Copy the deployed endpoint URL — it becomes `PROCESS_VIDEO_ENDPOINT` in the frontend.

### 2. S3 bucket

Create a bucket, disable "Block all public access" for clip playback (or serve via CloudFront),
and add a CORS policy allowing `PUT`/`GET` from your app origin.

### 3. Frontend

```bash
cd frontend
npm install
cp .env.example .env      # fill in all values
npm run db:push           # sync Prisma schema
npm run dev               # http://localhost:3000
```

Run the Inngest dev server alongside:

```bash
npm run inngest-dev
```

### 4. Razorpay

Grab the test **Key ID** and **Key Secret** from the Razorpay dashboard
(Settings → API Keys) and set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and
`NEXT_PUBLIC_RAZORPAY_KEY_ID` (same value as the Key ID). Payments are verified
server-side via HMAC signature — no webhook or CLI listener needed for local dev.

## Production deployment

- **Frontend** — Vercel. Set every var from `frontend/.env.example`; sync the
  Inngest app at `https://<domain>/api/inngest`. Use live-mode Razorpay keys.
- **Backend** — already live via `modal deploy`; Modal scales GPU containers to zero
  when idle.
- **Database** — `npm run db:migrate` for schema changes.

## Credits model

New users get 10 free credits. 1 credit = 1 clip generated. Credits are purchased via
Razorpay checkout (small/medium/large packs) and decremented by the Inngest job as clips
are produced.

## Acknowledgements

- [LR-ASD](https://github.com/Junhua-Liao/LR-ASD) — active speaker detection (see `backend/asd/LICENSE`)
- [WhisperX](https://github.com/m-bain/whisperX) — word-level transcription
