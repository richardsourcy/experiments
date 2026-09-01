# Sourcy planner study

A standalone Next.js participant study: one WhatsApp-style conversation with **Richard from Sourcy**. A research-backed planner builds a product-specific quote-readiness plan, stores confirmed facts separately from assumptions, and supplies just-in-time context to GPT-5.6 Luna or Terra. There is no per-message topic router.

## Setup

1. In Supabase, open the SQL Editor and run the migrations in order:
   - [`supabase/migrations/001_study.sql`](supabase/migrations/001_study.sql)
   - [`supabase/migrations/002_planner_v3.sql`](supabase/migrations/002_planner_v3.sql)
2. Copy `.env.example` to `.env.local` and set the server-side values. Do not commit this file and do not expose any value as `NEXT_PUBLIC_*`.
3. Install and run:

   ```bash
   npm install
   npm run dev
   ```

4. In Vercel, add the same environment variables for Production and deploy the connected repository.

## What is retained

Supabase stores anonymous conversation IDs, messages, plans, research findings and sources, fact state, completion decisions, end-to-end server response duration, retry attempts, failure events, and uploaded images. Images are stored in the private `study-uploads` bucket and are supplied again when they remain relevant.

The participant app deliberately contains no link to researcher metrics. Researcher results are available at `/results` and include p50/p95/p99 response latency, failures, participant transcripts, planner requirements, research, fact state, and completion decisions.

## Planner flow

1. Terra creates a fast structured draft plan so the first question does not wait for web research.
2. After the response is sent, Terra runs one coordinated research pass covering supplier quote inputs, product edge cases, compliance, and commercial feasibility.
3. Terra revises the plan in the background while preserving confirmed user facts and active conversation state.
4. The writer receives two separate artifacts: a focused next-question brief and a trusted facts/clarifications ledger, plus only the last four messages and the latest relevant image.
5. Automatic visible replies use Terra. The writer proposes fact updates and completion in structured output; a one-turn manual override remains available.
6. The application applies completion only when required facts exist or the user explicitly resolves the requirement as unknown/not applicable.
7. Concrete ambiguity signals can trigger a narrow Luna evaluator before Terra writes the reply. Material corrections trigger a fast replan followed by fresh background research.

With a direct OpenAI key, research can use live web search. With only an OpenRouter key, the planner still runs but marks uncited findings as model knowledge.

## Local debugging

On localhost, turn on **Verbose replies** to show the planner prompt and structured output, supplier-research prompt and findings, next-question brief, facts ledger, recent messages supplied, approximate context size, reply prompt, any conditional evaluator call, fact updates, model choice, completion decision, and stage timings as expandable purple messages in the chat. The initial planning request also displays an animated progress bar. This trace is intentionally unavailable in production and does not attempt to expose private model chain-of-thought.

## Security

The app uses only a Supabase service-role key on the server. Keep it, the OpenAI key, and the Gemini key out of chat, source control, and browser-accessible environment variables. Rotate any privileged key that has been exposed.
