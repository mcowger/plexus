# Stencil (omp pass) OAuth provider

Plexus exposes a Stencil Cloud subscription as the OAuth provider `stencil`.

## Upstream

| Item           | Value                                                          |
| -------------- | -------------------------------------------------------------- |
| Issuer         | `https://auth.stencil.so` (`/oauth/authorize`, `/oauth/token`) |
| Grant          | Authorization code with PKCE S256, form-encoded token requests |
| Client id      | `omp` (public client)                                          |
| Scopes         | `openid profile email offline_access`                          |
| Redirect URI   | `http://127.0.0.1:54547/callback`                              |
| API origin     | `https://cloud.stencil.so`                                     |
| Auth           | `Authorization: Bearer <access token>` on every route          |
| Client headers | `X-Stencil-Client`, `X-Session-ID`                             |

Access tokens last one hour. Refresh tokens rotate on every refresh, so the new
one must be persisted, and Plexus needs its own sign-in: sharing omp's stored
token makes the two invalidate each other. The device-authorization grant is
refused for this client, so login is paste-back: the browser is redirected to a
loopback URL that does not load, and the user pastes that URL into Plexus.

## Models and wires

`GET /v1/models` returns `<vendor>/<model>` ids, kept verbatim upstream. Each row
has `name`, `contextWindow`, `capabilities`, `available`, `poolTier` and
`listPrice` (USD per million tokens: `input`, `output`, `cacheRead`,
`cacheWrite`). Rows with `available: false` or without the `streaming`
capability are skipped.

| Model         | Endpoint               | Plexus api type |
| ------------- | ---------------------- | --------------- |
| `openai/*`    | `/v1/responses`        | `responses`     |
| `anthropic/*` | `/v1/messages`         | `messages`      |
| all others    | `/v1/chat/completions` | `chat`          |

Same-format requests pass through. Claude Code masking never applies. A
`priority` service tier is sent as `x-stencil-speed: fast`, `ultrafast` as
`x-stencil-speed: ultrafast`.

## Decision judges

`POST /v1/systemone` takes `{model, state, questions}` (question types `noul`,
`choice`, `score`) and returns `{model, answers, usage}`. Judges are not listed
by `/v1/models`; Plexus seeds them as `decisions` models with access
`systemone`, only when the roster has at least one non-free model:
`jev-latest`, `jev-1.16.0`, `jev-1.14.0`, `jev-1.13.0`, `gemini-decision-2`.

For image-capable judges, send a top-level `assets` map on `/v1/systemone` or
`/v1/decisions`. Use each key as a reference in `state`, `instructions`, or
`criteria`. Set `data_base64` to the file's base64 data without a `data:`
prefix. Plexus detects the format from the bytes. `type: "image"` and `format`
are optional. Multipart uploads aren't supported.

Plexus passes PNG and JPEG files through unchanged when both sides are 280 to
1568 pixels. It scales smaller or larger images proportionally to the nearest
limit and adds white padding if the aspect ratio prevents both sides from
fitting. Resized images and other supported formats (including WebP, BMP, and
the first frame of a GIF) go upstream as PNG. Each input image must fit within
16 MiB and 16,777,216 pixels. Plexus sends `TypeSafe-Danger-Zone-Images: true`
upstream for requests with assets.

## Spotlight

`GET /v1/spotlight` is an access check (204 when allowed). `POST /v1/spotlight`
ranks `items` (strings) against `questions` and returns
`{answers, model, usage: {input_tokens}}`. Models: `whiskers-latest`,
`whiskers-1.0.0`.

Plexus serves both at `/v1/spotlight` as a raw passthrough: 32 MiB body limit,
`identity`, `gzip` or `zstd` content encoding forwarded unchanged, upstream
status and error body relayed. There is no alias routing: the first enabled
Stencil provider that the API key may access is used. The key's model lists and
quotas apply to the requested `model`.

A 401 from Stencil, on any route or the quota check, refreshes the token and
retries once.

## Usage quota

`GET /v1/usage` returns `plan`, `windows.rolling5h` and `windows.weekly7d`
(`usedFraction` 0..1, `resetsAt` unix seconds or null, `state`), and
`pollAfter`. The `stencil` quota checker reports the two windows.

## Not covered

Web search (`/v1/search`), image models, and the delta tunnel.
