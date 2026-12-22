# InterviewCoach

Practice behavioral and technical interviews with a Gemini-powered interviewer tailored to a job description.

## Quickstart

Node.js 20 or newer is required.

```bash
npm install
npm start
```

Then open `http://localhost:3000`.

The server needs a Gemini API key. Either:

- Set it in the environment before starting:
  - bash: `GEMINI_API_KEY=... npm start`
  - PowerShell: `$env:GEMINI_API_KEY = "..."; npm start`
- Or copy `.env.example` to `.env`, fill it in, and start with `node --env-file=.env server.js`.
- Or set `API_ADMIN_KEY` on the server and paste the Gemini key into the in-app dialog. The dialog asks for the admin key too; without `API_ADMIN_KEY` the key cannot be changed from the browser.

Paste the job description and resume in the setup panel to personalize the interview flow.

## Configuration

All settings are environment variables; every one is optional except a Gemini key from one of the sources above.

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | none | Gemini key used for model calls. Held in server memory only. |
| `API_ADMIN_KEY` | none | Secret required by `POST`/`DELETE /api/key`. When unset, those routes answer 503. |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Model to try first. The server falls back to `gemini-2.5-flash` and `gemini-2.5-pro` if a model is unavailable. |
| `PORT` | `3000` | Port to listen on. |
| `RATE_LIMIT_PER_MINUTE` | `20` | Interview requests allowed per client IP per minute. |
| `MAX_CONCURRENT_REQUESTS` | `8` | Model calls allowed in flight at once; further requests get 503 `busy`. |
| `LLM_TIMEOUT_MS` | `30000` | Time allowed for one interview turn before the server answers 504. |
| `TRUST_PROXY` | none | Express `trust proxy` value (for example `1`) when running behind a reverse proxy, so rate limits see the real client IP. |

## How it works (LangChain, LLM, RAG, memory)

- **LangChain:** The server builds structured chat messages (system + history) and invokes Gemini through LangChain's `ChatGoogleGenerativeAI` client.
- **LLM:** Gemini 2.0 Flash generates interviewer questions and feedback using the job description, resume, and chat history.
- **RAG:** A lightweight local knowledge base (`data/knowledge_base.json`) is searched via keyword matching from the job description and focus areas. Matching snippets are injected into the system prompt to guide the interviewer.
- **Memory:** The last 12 turns plus the job description are sent on each request to keep the interview coherent without excessive token use.

## Tech stack and flow

- **Backend:** Node.js + Express (`server.js`, `src/`)
- **LLM layer:** LangChain (`@langchain/core`, `@langchain/google-genai`) with Gemini 2.0 Flash
- **Frontend:** Vanilla HTML/CSS/JS (`public/`)
- **Retrieval data:** Local JSON knowledge base (`data/knowledge_base.json`)
- **Persistence:** Browser `localStorage` for drafts/session UI state; API key held in server memory

Flow overview:
- UI collects job description, resume, mode, and answers.
- Client sends inputs + recent history to `POST /api/interview`.
- Server validates the request, retrieves keyword-matched snippets, builds a system prompt, and sends messages via LangChain.
- Gemini returns the next interviewer response; UI renders it as text (never as HTML), appends it and persists state locally.

## Project layout

- `server.js`: Express app factory (`createApp`), routes, security headers, startup and graceful shutdown
- `src/validation.js`: request validation and input limits
- `src/rate-limit.js`: in-memory fixed-window rate limiter
- `src/prompt.js`: knowledge-base retrieval and prompt building
- `src/gemini.js`: Gemini client with timeout, model fallback and error mapping
- `public/`: Frontend UI (`index.html`, `styles.css`, `app.js` for DOM wiring, `lib.js` for session logic)
- `data/knowledge_base.json`: Prompt snippets for lightweight retrieval
- `test/`: automated tests; `test-support/`: test helpers (fake model, fake DOM)

## API

All responses are JSON. Errors have the shape `{ "error": "message", "code": "machine_code" }`.

- `GET /api/status`: `{ hasKey, canSetKey, model }`
- `POST /api/key`: save the Gemini key for the running process. Body `{ "apiKey": "..." }`, admin key in the `X-Admin-Key` header. Limited to 10 attempts per 15 minutes per IP.
- `DELETE /api/key`: clear the key. Same admin key header.
- `POST /api/interview`: generate the next interviewer response. Body:

  ```json
  {
    "jobDescription": "required, 40-6000 characters",
    "resume": "optional, up to 6000",
    "mode": "behavioral | technical | both",
    "targetRole": "optional",
    "experienceLevel": "optional",
    "focusAreas": ["up to 8 short strings"],
    "questionsRemaining": 3,
    "history": [{ "role": "user | assistant", "content": "..." }],
    "directive": "optional instruction for this turn"
  }
  ```

  Returns `{ "text": "..." }`. Only the last 12 history turns are used; over-long text fields are truncated to their limits. Request bodies over 256 KB are rejected.

Error codes: `invalid_request` (400), `unauthorized` (401), `not_found` (404), `payload_too_large` (413), `rate_limited` (429, with `Retry-After`), `no_api_key` / `busy` / `admin_key_not_configured` / `upstream_rate_limited` (503), `upstream_auth` / `upstream_model` / `upstream_empty` / `upstream_error` (502), `upstream_timeout` (504), `internal_error` (500). Upstream error details are logged on the server and never sent to the browser.

## Testing

```bash
npm test
```

The suite uses the built-in Node.js test runner and needs no network access or API key: the model is replaced by a fake, the HTTP routes run against a server on a random local port, and the browser code runs against a small fake DOM built from `public/index.html`.

Run a single file with `node --test test/server.test.js`.
