# Sourcy routing study

A standalone Next.js participant study: one WhatsApp-style conversation with **Richard from Sourcy**. The app routes configured sourcing topics to GPT-5.6 Terra and the remaining turns to GPT-5.6 Luna, while recording durable study data in Supabase.

## Setup

1. In Supabase, open the SQL Editor and run [`supabase/migrations/001_study.sql`](supabase/migrations/001_study.sql).
2. Copy `.env.example` to `.env.local` and set the server-side values. Do not commit this file and do not expose any value as `NEXT_PUBLIC_*`.
3. Install and run:

   ```bash
   npm install
   npm run dev
   ```

4. In Vercel, add the same environment variables for Production and deploy the connected repository.

## What is retained

Supabase stores anonymous session IDs, messages, routing snapshots, response duration, retry attempts, failure events, and uploaded images. Images are stored in the private `study-uploads` bucket. The model APIs receive the entire selected conversation history; images are supplied again when a later provider needs them.

The participant app deliberately contains no link to researcher metrics. Aggregate metrics are available at `/results` and include p50/p95/p99 latency, failures, and routing transitions; no transcripts are shown there.

## Security

The app uses only a Supabase service-role key on the server. Keep it, the OpenAI key, and the Gemini key out of chat, source control, and browser-accessible environment variables. Rotate any privileged key that has been exposed.
