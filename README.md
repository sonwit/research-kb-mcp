# Shelf

Shelf (repository `research-kb-mcp`, package `shelf-mcp`) is a local [MCP](https://modelcontextprotocol.io) server for research lookup and a private
knowledge base with citations. An agent can use it to find papers, see quality signals, fetch legally available full
text, and search your own indexed documents (PDF, EPUB, HTML, JATS XML, DOCX, Markdown) with short excerpts and
citations that point to a page or section.

The first version was set up for **real-time rendering**. The field is controlled by domain profiles in
`config/domains/*.json`, and `search_papers` can choose a profile per search. Profiles are included for real-time
rendering (the default), game development, sports science, web development, AI agents and sewing/textiles. Documents in
the knowledge base can be tagged by topic.

- TypeScript on Node 22, the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), stdio and Streamable HTTP transports
- Metadata from OpenAlex, Semantic Scholar, Crossref, Unpaywall and arXiv, merged on DOI
- PDF parsing with [Docling](https://github.com/docling-project/docling-serve) as a local service (Docker Compose)
- SQLite with FTS5 (BM25) and [sqlite-vec](https://github.com/asg017/sqlite-vec) for combined keyword and vector search,
  re-ranked by a local cross-encoder

The knowledge base is a SQLite file in `data/` on your machine. Document text is only sent to the services you
configure: docling-serve for parsing (local by default) and, if you choose `EMBEDDING_PROVIDER=openai`, your embedding
endpoint. The default embedding and re-ranking models run in-process. Research lookup (`search_papers` and related tools)
calls the public APIs listed under [Sources, terms and limits](#sources-terms-and-limits).

## Why

Language models now accept very long contexts, so it is fair to ask why a retrieval step is still needed. For a
personal research library it is, for these reasons:

- **The corpus is larger than the context.** A shelf of books and papers is easily tens of millions of tokens. Even
  where it would fit, it would have to be sent again on every call.
- **Cost and latency per call.** `search_knowledge` returns at most 20 hits, at most 3 excerpts per document and at most
  `KB_MAX_EXCERPT_CHARS` (400 by default) characters per excerpt. The agent reads a few kilobytes instead of whole books.
- **Less noise.** The model only sees the passages that matched the question, not hundreds of pages around them.
- **Citations with page and section.** Every chunk keeps its section path and page numbers from parsing, and every hit
  comes with a ready-made citation (title, DOI/arXiv/URL, page, section). The agent can point to where a claim comes
  from, and you can check it.
- **Updates without rebuilding.** Documents are added, replaced (`replace: true`) or deleted one at a time, each in its
  own transaction. Changing the embedding model rebuilds the index from the stored chunks (`npm run kb:reembed`)
  without fetching or parsing anything again.

Why the search is built the way it is:

- **Hybrid search (BM25 + vectors).** Keyword search finds exact terms such as names, acronyms and technical words that
  an embedding model may blur. Vector search finds passages that say the same thing in other words or in another
  language (the default embedding model is multilingual, so a Norwegian question can find an English paper). The two
  rankings are combined with reciprocal rank fusion, which needs no calibration between BM25 scores and cosine
  distances.
- **Re-ranking with a cross-encoder.** A cross-encoder reads the question and each candidate passage together, which
  ranks better than comparing two separately computed vectors, but is too slow to run over the whole corpus. Shelf
  therefore re-ranks only the best 20 hybrid hits. In the retrieval eval (32 covered questions over a fixed corpus of
  CC BY papers) it raised recall@1 from 0.63 to 0.84, at about 0.4 s per search on a laptop CPU
  ([details](docs/evaluation.md#re-ranking-8-december-2026)). It can be turned off with `RERANK_ENABLED=false`.
- **License status per document.** Every indexed document stores its license, where the license came from, and a
  status (`open`, `restricted` or `unknown`). Search results show it, so an agent can tell what may be quoted or shared
  and what is for private reading only. Unknown is treated as not free to share.

## How it works

```
 file or URL ─▶ download / import ─▶ parse ─────────▶ chunk ─────────▶ embed + index ─▶ SQLite
               (network guard,      (Docling for     (~1200 chars,     (FTS5 BM25,
                robots.txt,          PDF/HTML/DOCX;   section-bound,    sqlite-vec,
                license lookup,      own parsers for  page numbers,     title + section
                DRM check)           EPUB/JATS/text)  tables apart)     path as context)

 question ─▶ BM25 + vector search ─▶ reciprocal rank fusion ─▶ cross-encoder re-rank ─▶ excerpts + citations
```

1. **Ingest** (`src/kb/ingest.ts`): a document comes from a URL, an open-access lookup for a DOI/arXiv ID, or a file in
   the import folder. Downloads go through a network guard that refuses local and private addresses, respect
   `robots.txt`, and reject bot checks, landing pages and DRM. The SHA-256 of the content and the DOI/arXiv/ISBN
   prevent duplicates.
2. **Parse** (`src/parsers/`): PDF, HTML and DOCX go to a local docling-serve over HTTP. Docling returns text with
   headings, page numbers, tables and (optionally) formulas as LaTeX. EPUB, JATS XML, Markdown and text have their own
   parsers.
3. **Chunk** (`src/kb/chunker.ts`): chunks of about 1200 characters that never cross a section boundary, with sentence
   overlap. Each chunk keeps its section path and pages. Tables become separate chunks. Reference lists are skipped.
4. **Index** (`src/kb/store.ts`, `src/kb/embeddings.ts`): the title and section path are put in front of each chunk
   before it is embedded and written to the keyword index. Vectors come from a local transformers.js model by default,
   or from an OpenAI-compatible endpoint such as Ollama.
5. **Search** (`src/kb/search.ts`, `src/kb/rerank.ts`): BM25 and cosine search run in parallel, are fused with RRF and
   re-ranked by the cross-encoder. The response contains short excerpts, a citation and the license status for each hit.
6. **MCP tools** (`src/server.ts`): 13 tools over stdio or Streamable HTTP. Seven are for research lookup
   (`search_papers`, `get_paper`, `get_citations`, `find_open_access`, `list_profiles`) and ingestion (`ingest_document`,
   `ingest_status`); six are for the knowledge base (`search_knowledge`, `list_documents`, `list_import_files`,
   `list_tags`, `tag_documents`, `delete_documents`). See [Tools](#tools).

## Contents

- [Tools](#tools)
- [Running locally](#running-locally)
- [Connecting an MCP client](#connecting-an-mcp-client)
- [Docker](#docker)
- [Environment variables](#environment-variables)
- [Sources, terms and limits](#sources-terms-and-limits)
- [Quality signals](#quality-signals)
- [The knowledge base](#the-knowledge-base)
- [Code layout](#code-layout)
- [Choices and reasons](#choices-and-reasons)
- [Testing and evaluation](#testing-and-evaluation)
- [Known weaknesses](#known-weaknesses)
- [License](#license)

## Tools

| Tool | What it does |
|---|---|
| `search_papers` | Searches OpenAlex, Semantic Scholar, Crossref and arXiv at once. Filters for year (`yearFrom`, `yearTo`), venue (`venue`, including aliases from the profile such as `HPG`, `BJSM`, `NeurIPS`) and domain profile (`profile`). Hits are merged on DOI/arXiv ID. The response shows which sources answered. |
| `list_profiles` | The domain profiles `search_papers` can use, with fields of study, arXiv categories, sources and venue aliases. |
| `get_paper` | Metadata, abstract and quality signals for one paper. Optional: recommendations from Semantic Scholar. |
| `get_citations` | Papers that cite (`direction: "citations"`) or are referenced by (`"references"`) a paper, with `offset`/`limit` and `nextOffset`. Semantic Scholar first (influential marking), OpenAlex as the fallback, and for references the publisher's reference list in Crossref as the last fallback. |
| `find_open_access` | Legal full-text locations with license, license status, version and OA status. |
| `ingest_document` | Downloads from a legal URL or imports a local file (PDF, EPUB, HTML, JATS XML, DOCX, Markdown, text), then parses, chunks and indexes it. Files with DRM are rejected. With only `paperId` the server tries the legal candidates in turn. Rejects bot checks and landing pages. Does not index the same document twice. Optionally takes `tags`. Runs as a background job (one document at a time): waits up to `waitSeconds` (default 60) and returns the result, or a `jobId` if it is still running. |
| `ingest_status` | State of background ingest jobs: queued, running (latest progress message, elapsed time), done (with the result) or failed. With `jobId` it shows one job and can wait up to `waitSeconds`; without it, it lists active and recently finished jobs. Jobs live in memory and are lost on restart. |
| `search_knowledge` | Hybrid search in the knowledge base. Returns short excerpts with title, DOI/arXiv/URL, page and section, a ready-made citation, license status and tags. Can be narrowed with `tags` (`tagsMode`: `any`/`all`). |
| `list_documents` | What is indexed, with license, license status, source, tags and time. Can be filtered by `tags`. |
| `list_import_files` | Files in the import folder (subfolders too), whether they can be parsed and whether they are already indexed. Each `path` goes straight into `ingest_document`. `onlyNew: true` shows what is left. |
| `list_tags` | All tags with the number of documents. The agent should run this before tagging. |
| `tag_documents` | Adds and removes tags on existing documents. Only changes the tags. |
| `delete_documents` | Deletes documents with their chunks, vectors, tags and the private copy of the file. Without `confirm: true` it only shows what would be deleted. The file in the import folder is not touched. |

Identifiers can be given as a DOI (`10.1145/3592433`, `https://doi.org/…`), arXiv (`2308.04079`, `arXiv:2308.04079v2`,
`https://arxiv.org/abs/…`), OpenAlex (`W2741809807`) or Semantic Scholar (40 hex characters, `CorpusId:123`).

A typical flow for an agent: `search_papers` → `get_paper` → `find_open_access` → `ingest_document` → `search_knowledge`.

## Running locally

Requirements:

- Node.js 22.13 or newer. Tested with Node 22.23/npm 10 and Node 24.22/npm 11.
- Docker with Compose, for PDF parsing. Docling uses about 10 GB of disk and 2–3 GB of RAM.
- Build tools: `build-essential` on Debian/Ubuntu or the Xcode Command Line Tools on macOS. Prebuilt
  binaries for `better-sqlite3` are included, but npm 11 still runs `node-gyp rebuild` during `npm ci`,
  and without `make` and `g++` the installation fails.

```bash
npm ci
```

```bash
npm run build
```

```bash
cp .env.example .env
```

Fill in `.env` (see [Environment variables](#environment-variables)). At least these should be set:

- `CONTACT_EMAIL`: your own email. Required by Unpaywall and gives access to Crossref's "polite pool".
- `OPENALEX_API_KEY`: a free key from <https://openalex.org/settings/api>. Without a key you share a very small daily budget with everyone on the same IP.
- `SEMANTIC_SCHOLAR_API_KEY`: recommended, apply at <https://www.semanticscholar.org/product/api#api-key-form>.

Start PDF parsing (Docling). The first time, the image (~2 GB) and the formula model (~0.5 GB) are downloaded:

```bash
docker compose up -d docling
```

Check that everything works without a network:

```bash
npm test
```

Data is stored in `data/` (gitignored): `kb.sqlite` (the knowledge base), `cache.sqlite` (API cache, can be deleted),
`files/` (downloaded originals, private), `models/` (embedding model) and `import/` (the default import folder for your own files).

## Connecting an MCP client

The server speaks MCP over stdio by default. It reads `.env` in the project folder automatically, so the keys do not
need to be in the client configuration. Variables the client sets in its `env` field take precedence over `.env`.

Use absolute paths. If Node is installed with nvm, you must also use the full path to `node`
(see `which node`), because clients and SSH do not read the shell profile.

**Claude Code**, when the client runs on the same machine:

```bash
claude mcp add shelf -- /PATH/TO/node /ABSOLUTE/PATH/research-kb-mcp/dist/index.js
```

**Claude Code on another machine**, with the server on, for example, a home server. This requires SSH with a key,
and no profile files on the server may write to stdout:

```bash
claude mcp add shelf -- ssh myserver /PATH/TO/node /ABSOLUTE/PATH/research-kb-mcp/dist/index.js
```

**Claude Desktop** and other clients with a JSON configuration (`claude_desktop_config.json`, `.mcp.json` etc.):

```json
{
  "mcpServers": {
    "shelf": {
      "command": "/PATH/TO/node",
      "args": ["/ABSOLUTE/PATH/research-kb-mcp/dist/index.js"]
    }
  }
}
```

Note: `ingest_document` with a PDF can take several minutes, and long books much more (see
[PDF parsing](#pdf-parsing-docling)). MCP clients only wait a few minutes for one tool call (claude.ai stops after about
four), so ingestion runs as a background job on the server. The call waits up to `waitSeconds` (default 60, at most 120)
and returns the result if it is done; otherwise it returns `status: "running"` (or `"queued"`) with a `jobId`, and the job
keeps running after the call has returned. Check it with `ingest_status`. Calling `ingest_document` again for the same
source while it is running joins the running job instead of parsing it twice. Jobs run one at a time, since docling-serve
parses one document at a time anyway. The job list lives in memory: after a restart, check `list_documents` or
`list_import_files`. A document is only written to the knowledge base when it is finished, so an interrupted job leaves
nothing behind. While a call is waiting, the server sends progress notifications (`notifications/progress`) when the
client asks for them.

How long one document may take is set by `DOCLING_TIMEOUT_S` (default 1800 s), not by the MCP client. Shelf uses the
asynchronous docling-serve API, so `DOCLING_SERVE_MAX_SYNC_WAIT` has no effect. For long books without formulas,
`DOCLING_FORMULA_ENRICHMENT=false` is several times faster.

Behind an HTTP proxy: Node's built-in `fetch` does not use `HTTPS_PROXY` automatically. Start with
`NODE_USE_ENV_PROXY=1` (Node ≥ 22.21) in the environment. Document downloads then also go via the proxy; addresses are
still checked before each request, but IP pinning when connecting is off (the proxy does the DNS lookup).

### HTTP mode (connector in claude.ai)

To use Shelf as a custom connector in claude.ai or on mobile, the server can run with Streamable HTTP instead of stdio.
stdio is still the default, so existing Claude Code setups are not affected.

```bash
MCP_TRANSPORT=http MCP_HOST=127.0.0.1 MCP_PORT=3335 MCP_TOKEN=<token> node dist/index.js
```

- **Endpoints:** `POST /mcp` (MCP, requires the token) and `GET /healthz` (no token, only answers `{"status":"ok"}`).
  `GET`/`DELETE /mcp` give 405, because the server is stateless: every request gets its own MCP instance, and they all
  share the same database and HTTP clients.
- **Token:** `Authorization: Bearer <MCP_TOKEN>`, compared in constant time. The server refuses to start in HTTP mode
  without a token or with a token shorter than 32 characters. Create one with `openssl rand -hex 32`, and put it in a
  file only the service can read (`MCP_TOKEN_FILE`), not in the repository.
- **Host and Origin:** Only `localhost`, `127.0.0.1`, `::1` and the host names in `MCP_ALLOWED_HOSTS` are accepted in the
  Host header (protection against DNS rebinding). Behind Tailscale Funnel the Funnel name must be listed there, e.g.
  `MCP_ALLOWED_HOSTS=myserver.example.ts.net`. If `MCP_ALLOWED_ORIGINS` is set, requests with another Origin are rejected.
- **Listen only on loopback** and let a tunnel (Tailscale Funnel, a reverse proxy with TLS) provide the public address.
  The tunnel must forward the path as `/mcp`.
- **Long calls:** PDF ingestion streams progress over SSE, and the server has no limit of its own on how long a request
  may take. The tunnel or the client may still have one.

When the server can be reached from outside, the network guard for `ingest_document` matters, see
[Sources, terms and limits](#sources-terms-and-limits). It is always on.

## Docker

CI builds an image on every push to `main` and publishes it to `ghcr.io/sonwit/research-kb-mcp` (private) with the tags `main` and
`sha-<short commit>`. On pull requests the image is only built, not published. `linux/amd64` only. You can also build
it yourself: `docker build -t research-kb-mcp .`

The image runs in HTTP mode on port 3335 as non-root (`node`, 1000:1000), and works with a read-only root filesystem.
Everything written goes to `/data` (database, file copies, the embedding model) and `/tmp`. The import folder is `/import`.

```yaml
services:
  shelf:
    image: research-kb-mcp          # the image you built
    user: "<uid>:<gid>"            # the owner of the data on the host
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    volumes:
      - ./data:/data
      - ./import:/import
    secrets: [shelf_mcp_token]
    environment:
      MCP_TOKEN_FILE: /run/secrets/shelf_mcp_token
      DOCLING_URL: http://docling:5001
      MCP_ALLOWED_HOSTS: <your public host name, if any>
secrets:
  shelf_mcp_token:
    file: ./secrets/mcp_token       # openssl rand -hex 32 > secrets/mcp_token
```

The image has a `HEALTHCHECK` against `/healthz`. `MCP_HOST` is `0.0.0.0` in the container, so the port should only be
published on loopback or reached through an internal Docker network. The container should also sit on a network that
cannot reach the LAN or Tailscale. The network guard in the code applies regardless.


## Environment variables

All are optional. See `.env.example` for a commented template.

| Variable | Default | Description |
|---|---|---|
| `CONTACT_EMAIL` | – | Your email. Required for Unpaywall; gives Crossref polite pool access and is sent in the `User-Agent`. |
| `OPENALEX_API_KEY` | – | OpenAlex key (sent as `api_key`). |
| `SEMANTIC_SCHOLAR_API_KEY` | – | Semantic Scholar key (`x-api-key`). |
| `SOURCES_ENABLED` | all | Comma-separated: `openalex,semanticscholar,crossref,unpaywall,arxiv`. |
| `DOMAIN_PROFILE` | `realtime-rendering` | Default profile for `search_papers`: a file in `config/domains/` (without `.json`). |
| `DOMAIN_CONFIG_DIR` | `config/domains` | Folder with domain profiles. |
| `KB_DATA_DIR` | `data` | Storage folder (relative to the project). |
| `IMPORT_ALLOWED_DIRS` | `<KB_DATA_DIR>/import` | Folders `ingest_document` may read local files from (comma-separated). |
| `MAX_DOWNLOAD_MB` | `50` | Largest file that is downloaded or imported. |
| `HTTP_TIMEOUT_MS` | `20000` | Timeout per API request. |
| `HTTP_MAX_RETRIES` | `3` | Retries on 429/5xx/network errors (exponential backoff with jitter). |
| `HTTP_MAX_RETRY_AFTER_S` | `30` | Longest `Retry-After` we wait for. Longer demands pause the source until the time the service gives. |
| `CACHE_TTL_HOURS` | `24` | Lifetime of the API cache (`0` = in memory only). |
| `DOCLING_URL` | `http://localhost:5001` | docling-serve. |
| `DOCLING_TIMEOUT_S` | `1800` | Maximum time for parsing one document. |
| `DOCLING_FORMULA_ENRICHMENT` | `true` | Formulas as LaTeX. About 4–7 times slower on CPU in the test. |
| `DOCLING_OCR` | `false` | OCR for scanned PDFs. |
| `EMBEDDING_PROVIDER` | `transformers` | `transformers` (local model), `openai` (OpenAI-compatible API, e.g. Ollama), `hash` (no model, weak) or `none` (keywords only). |
| `EMBEDDING_MODEL` | `Xenova/multilingual-e5-small` | Model name. Multilingual, so questions in other languages (e.g. Norwegian) find English papers. |
| `EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY` | – | For `openai`, e.g. `http://localhost:11434/v1` (Ollama). |
| `RERANK_ENABLED` | `true` | Re-rank `search_knowledge` hits with a local cross-encoder. `false` turns it off: hits are then in hybrid (fusion) order, as before, and the model is never loaded. |
| `RERANK_MODEL` | `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1` | Cross-encoder (transformers.js, ONNX on CPU). Multilingual, chosen from the [retrieval eval](docs/evaluation.md#re-ranking-8-december-2026). Downloaded to `<KB_DATA_DIR>/models` on the first search. |
| `RERANK_DTYPE` | `fp32` | Which ONNX weights to load (`fp32`, `fp16`, `q8`, `int8`, `uint8`, `q4`, `bnb4`, `q4f16`). Must exist for the model, e.g. `q8` for `Xenova/bge-reranker-base`. |
| `RERANK_CANDIDATES` | `20` | How many of the best hybrid hits the cross-encoder scores (1 to 200), at least the search's `limit`. The search fetches at least this many hits from each retriever. In the eval 30, 50 and 100 found no more than 20, and the time per search grows about linearly. |
| `RERANK_MAX_LENGTH` | `512` | Max tokens per question and chunk pair; longer chunks are cut. |
| `CHUNK_TARGET_CHARS` / `CHUNK_OVERLAP_CHARS` | `1200` / `150` | Size and overlap of chunks. |
| `KB_MAX_EXCERPT_CHARS` | `400` | Maximum length of each excerpt from `search_knowledge`. |
| `LOG_LEVEL` | `info` | Logs to stderr (stdout is the MCP channel). |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` (see [HTTP mode](#http-mode-connector-in-claudeai)). |
| `MCP_HOST` / `MCP_PORT` | `127.0.0.1` / `3335` | Address and port in HTTP mode. |
| `MCP_TOKEN` | – | Bearer token, required in HTTP mode (at least 32 characters). Secret. |
| `MCP_ALLOWED_HOSTS` | – | Extra host names accepted in the Host header, comma-separated. |
| `MCP_ALLOWED_ORIGINS` | – | If set: allowed Origin values, comma-separated. |
| `<NAME>_FILE` | – | Read `MCP_TOKEN`, `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY` or `EMBEDDING_API_KEY` from a file instead, e.g. `MCP_TOKEN_FILE=/run/secrets/shelf_mcp_token`. A trailing newline is removed. If both `<NAME>` and `<NAME>_FILE` are set, the server does not start. |

If you switch embedding model, or update to a version that changes the chunk context (see
[The knowledge base](#the-knowledge-base)), the keyword index and the vectors must be rebuilt from the stored chunks.
Stop the server first. Documents are not fetched or parsed again, and the database schema does not change.

```bash
npm run kb:reembed
```

In Docker, run the same image with the same environment and `/data` volume as the server, with the server stopped:

```bash
docker compose stop shelf
docker compose run --rm --no-deps shelf node dist/reindex.js
docker compose start shelf
```

The server logs a warning at startup when the knowledge base was indexed with an older chunk context. Search keeps
working until it is rebuilt, but with the old index. The check is one marker for the whole knowledge base: after a
rollback to an older image and back, run the rebuild again if documents were ingested in between.

## Sources, terms and limits

API documentation, authentication and limits were checked on 2 November 2026.

| Source | Used for | Authentication and limits (Nov. 2026) | Terms |
|---|---|---|---|
| [OpenAlex](https://help.openalex.org) | Search, metadata, citations per year, OA locations, retractions (Retraction Watch) | Key as `api_key`. Cost-based daily budget: without a key $0.10/day shared per IP (a search costs $0.001), free key $1/day. `mailto`/polite pool has been retired. | Data CC0 |
| [Semantic Scholar](https://api.semanticscholar.org) | Search, influential citations, citations/references, recommendations, OA PDF | `x-api-key`. With a key 1 request/s; without a key a shared pool that often gives 429. | Restricted license, credit Semantic Scholar, no redistribution of the API |
| [Crossref](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) | DOI lookup, publisher license, retractions/corrections (`updated-by`, Retraction Watch), relations | No key. Search/lists: 1 request/s (public), 3/s with `mailto`. Single lookups 5/10 per s. | Metadata mostly free |
| [Unpaywall](https://unpaywall.org/products/api) | Legal OA links from a DOI | Requires a real email in every request. 100,000 requests/day. The search endpoint has been retired. | Impactstory's terms |
| [arXiv](https://info.arxiv.org/help/api/) | Search, metadata, full text (PDF), license via OAI-PMH | At most one API request every 3 seconds, one connection. `robots.txt` has `Crawl-delay: 15` for arxiv.org. | Metadata CC0. Storing for personal use/research is allowed; PDFs must not be redistributed unless the license allows it. |

The server does the following to stay within the terms:

- **Legal sources only.** No support for shadow libraries. Known domains (Sci-Hub, LibGen, Anna's Archive, Z-Library etc.) are rejected explicitly.
- **No bypassing.** No cookies, logins or proxy tricks. On 401/402/403, or when an expected PDF turns out to be an HTML page, the server gives up and explains why.
- **robots.txt is respected** before downloading documents, including `Content-Signal`: if it says `ai-input=no` or `search=no`, nothing is fetched from the site, because the knowledge base builds a search index and gives excerpts to an AI agent. `ai-train=no` does not matter here, since nothing is used for training.
- **Rate limiting per host** (arXiv 3.1 s, arxiv.org 15 s, Crossref 1.1 s / 0.4 s with an email, Semantic Scholar 1.1 s), exponential backoff and respect for `Retry-After`. If a service asks us to wait longer than `HTTP_MAX_RETRY_AFTER_S`, the source is paused until the given time instead of being asked again.
- **Caching** of API responses in `data/cache.sqlite` (24 hours by default). API keys and emails are removed from the cache keys.
- **One source being down does not stop the lookup.** Every source runs in isolation, and the response has a `sources` list with `ok`, `error` (with the reason) or `skipped`.
- **The license is stored for everything indexed:** source URL, license, license URL, where the license came from (`user`, `open-access-lookup`, `unknown`) and OA status.
- **Local files** can only be imported from the folders in `IMPORT_ALLOWED_DIRS`, so an agent cannot read arbitrary files on the machine.
- **No downloads from local addresses.** Documents are fetched from URLs in tool input and from API responses (OA links), so
  an article with hidden instructions could otherwise make an agent fetch from services on the machine or the home network.
  Before every request, including every redirect (at most 5, also for robots.txt), the host name is resolved. The request
  is refused if an address is loopback, private (RFC1918, ULA), CGNAT/Tailscale (100.64.0.0/10), link-local, multicast,
  unspecified or an IPv4-mapped variant of these. The connection itself only uses addresses that passed the check (IP
  pinning), so DNS rebinding does not work. Calls to Docling, the embedding endpoint and the fixed API hosts are exempt,
  because they come from the configuration and not from tool input.

### License status

| Status | Meaning |
|---|---|
| `open` | Creative Commons or public domain. Sharing allowed on the license's terms (attribution, NC, ND …). |
| `restricted` | A known license without a general right to share: arXiv's default license (`arxiv-nonexclusive`), publisher-specific read/TDM licenses. May be read and used privately, but must not be shared on. |
| `unknown` | No license or an unknown one. **Clearly marked and treated as not free to share.** |

`search_knowledge` and `list_documents` show `licenseStatus` and `shareable` for every document.

## Quality signals

`get_paper` shows the signals **separately**. There is deliberately no combined quality score: the signals measure
different things, coverage varies between sources, and a weighting would give a false impression of precision.

| Signal | Source | Note |
|---|---|---|
| Total citations | OpenAlex, Semantic Scholar, Crossref (separately) | The sources count differently; the numbers are not added up. |
| Citations per year | Average since publication, plus `counts_by_year` from OpenAlex | The average states which source and how many years it is based on. |
| Influential citations | Semantic Scholar | Semantic Scholar's model. |
| Venue and year | Crossref > OpenAlex > Semantic Scholar > arXiv | Pure preprints are marked as `arXiv (preprint)`. |
| Retracted | Crossref (`updated-by`, incl. Retraction Watch), OpenAlex (`is_retracted`) | `retracted`, `expression_of_concern`, `no_notice_found` (not a guarantee) or `unknown`. |
| Code or data | Links in the abstract, arXiv comment and Crossref relations | `found`, `not_found_in_checked_metadata` or `unknown`. |

Missing signals are listed in `missing` with the reason (e.g. "source unavailable: Semantic Scholar" or "DOI missing").
**Missing data is not read as low quality.**

**Citations measure attention, not validity.** A high count can be due to criticism, age or the size of the field; a
low count can be because the work is new or niche. The same explanation comes with every response (`disclaimer`).

## The knowledge base

The knowledge base is **private and local** (`data/kb.sqlite`). It is not shared, and the server has no function for exporting documents.

- **Ingestion:** download (or import) → SHA-256 → metadata and license → parsing (Docling for PDF/HTML/DOCX, own parsers for EPUB, JATS XML and `.md`/`.txt`) → chunking → embeddings → one transaction in SQLite.
- **Bot checks and landing pages are not indexed.** Pages with known challenges (Cloudflare "Just a moment", PMC "Checking your browser", Anubis, PerimeterX etc.), redirects or almost no text are rejected with suggestions for legal alternatives: `find_open_access`, a direct PDF link or importing a file. The server does not try to get around the checks.
- **PMC articles** (pmc.ncbi.nlm.nih.gov, ncbi.nlm.nih.gov/pmc, europepmc.org) are fetched as JATS XML from the official Europe PMC REST API, with license and DOI, instead of from the web page. This only works for the open access subset, and JATS has no page numbers, so citations show the section.
- **Several candidates:** with only `paperId`, up to four legal locations from `find_open_access` are tried in turn until one gives the actual document.
- **No duplicates:** the same content (SHA-256) gives `already_indexed`. The same DOI or arXiv ID with different content (e.g. a new version) also gives `already_indexed`, with the option of `replace: true`.
- **Chunking:** chunks of about 1200 characters that never cross section boundaries, with overlap in whole sentences. Every chunk has a section path (e.g. `5 Optimization › 5.2 Adaptive Control`) and page numbers. Tables become separate chunks (Markdown). Reference lists and acknowledgements are not indexed (use `get_citations`).
- **Chunk context:** before a chunk is embedded and put in the keyword index, the document title and section path
  are put in front of it (`3D Gaussian Splatting … > 5 Optimization > 5.2 Adaptive Control`). The embedding also gets
  up to 200 characters from the end of the previous chunk and the start of the next one, when they are in the same
  section. Only the index sees this: chunks, excerpts and citations are unchanged. Measured in
  [docs/evaluation.md](docs/evaluation.md#chunk-context-8-december-2026).
- **Search:** BM25 (FTS5, porter stemming) and cosine vector search (sqlite-vec) are combined with reciprocal rank fusion. Every hit shows `keywordRank`, `vectorRank` and `vectorSimilarity`, and the response has a note when no hits contain the search terms.
- **Re-ranking:** a local multilingual cross-encoder reads the question together with each of the best `RERANK_CANDIDATES` (20) hybrid hits (title, section path and chunk text) and re-orders them, before the limit of three excerpts per document. Hits then show `rerank` (0–1), and the response has `reranked: true`. In the eval it raised recall@1 from 0.63 to 0.84 and Norwegian recall@1 from 0.33 to 0.67, at about 0.4 s per search on CPU (measured on a laptop) and about 1.4 to 1.8 GB more memory ([details](docs/evaluation.md#re-ranking-8-december-2026)). The model is downloaded (about 470 MB) and loaded on the first search, which then takes longer. If the model fails, the hits come in hybrid order with a note, and loading is not tried again for five minutes. `RERANK_ENABLED=false` turns it off.
- **Response:** short excerpts (at most `KB_MAX_EXCERPT_CHARS`, 400 characters by default) around the hits, at most 20 hits and at most 3 excerpts per document, never whole documents. Every hit has a ready-made citation, e.g.
  `Kerbl et al. (2023). “3D Gaussian Splatting …”. p. 5, section “5 Optimization …”. https://doi.org/10.1145/3592433.`

Your own files go in `data/import/` (or a folder in `IMPORT_ALLOWED_DIRS`) and are indexed with
`ingest_document { "path": "note.md", "license": "cc-by-4.0", "tags": ["running"] }`. A license that is not given becomes `unknown`.

### Books (EPUB) and DRM

DRM-free EPUB files (EPUB 2 and 3) can be imported from the import folder or downloaded from a legal URL. The file type
is recognized from the content, even when the Content-Type is generic.

- **Metadata from the OPF:** title, authors (the `aut` role when given), language, publisher, date/year and ISBN
  (the check digit is verified). A DOI in `dc:identifier` is also used. The same ISBN is not indexed twice, as for DOIs
  (`replace: true` replaces it).
- **Text in spine order:** chapter names from `nav.xhtml` (EPUB 3) or `toc.ncx` (EPUB 2), and subsections from the
  XHTML headings. The section path becomes "Chapter › Subsection". Non-linear parts (e.g. endnotes) come last
  as "Appendix: …". Footnotes (`epub:type="footnote"` etc.), tables and lists are included.
- **Page numbers:** printed page numbers from `page-list` or `epub:type="pagebreak"` when the book has them (Arabic numerals only).
  Otherwise the citation shows the chapter, e.g. `Garrish (2012). “Accessible EPUB 3”. ch. “Talk to Me: Media Overlays › Building an Overlay”. ISBN 9781449328030.`
- **Skipped:** images, CSS, fonts, scripts, forms and anything that points outside the book. Nothing is fetched from the network.
- **Watermarks:** lines with purchase wording ("licensed to", "purchased by", the Norwegian "kjøpt av", order numbers) are left out.
  The same applies to short lines with an email that recur in several places in the book. A contact address that appears once is kept.
  `dc:rights` is only used as the license if it does not contain an email address.
- **License:** bought books normally get `restricted` ("All rights reserved" in `dc:rights`) or `unknown`, and are not free to share.

**DRM is rejected, and the server never decrypts or removes protection.** An EPUB is rejected when it has:

- `META-INF/rights.xml` (Adobe ADEPT) or `META-INF/sinf.xml` (Apple FairPlay),
- `META-INF/encryption.xml` that encrypts anything other than fonts (font obfuscation with
  `http://www.idpf.org/2008/embedding` or `http://ns.adobe.com/pdf/enc#RC` is not DRM and is accepted),
- chapter files that are not readable text.

PDFs are rejected when they are encrypted with a security handler other than the standard one, or do not allow text
extraction (bit 5 in `/P`). Ordinary PDFs that are only encrypted without a password are let through. The error message
asks the user to buy DRM-free or watermarked.

**Zip handling:** EPUBs are extracted in memory with `fflate` (pure JS, no dependencies), never to disk. Paths with `..`,
absolute paths and backslashes are ignored. There are limits on the number of files (10,000), size per file (64 MB), total
extracted size (256 MB) and compression ratio (200:1). The size is counted while the data is extracted, not from the zip
headers, which can lie.

### Tags

Tags are English, lower case and in kebab-case (`strength-training`, `game-dev`, `mcp`). The server cleans up spaces,
capitals and `_`, but rejects other characters (e.g. the Norwegian `løping`) with an explanation, instead of guessing.
New tags that resemble existing ones (`gamedev`/`game-dev`, `sewings`/`sewing`) are flagged in the response. Synonyms
such as `jogging`/`running` cannot be detected automatically, so the tool descriptions ask the agent to run `list_tags` first.
Tags are stored in a separate table (`document_tags`) and never change text, chunks or vectors. They carry over when a
document is replaced, and are added when a document that is already indexed is submitted again with tags.

Existing databases are upgraded automatically at startup (schema version in `PRAGMA user_version`, now 3: v2 added tags,
v3 ISBN), without reindexing.

### PDF parsing (Docling)

Tested on an openly licensed paper with formulas (Kerbl et al., *3D Gaussian Splatting for Real-Time Radiance Field
Rendering*, arXiv:2308.04079, CC BY 4.0, 14 pages), on CPU in Docker. Details in [docs/pdf-parsing.md](docs/pdf-parsing.md).

| | Without formula enrichment | With formula enrichment (default) |
|---|---|---|
| Time (14 pages, CPU) | about 1–1.5 min | about 7–10 min |
| Formulas | 12 found, no LaTeX: raw text from the PDF (normalized, searchable, but often unreadable) | 12 of 12 as LaTeX, mostly correct |
| Tables | 9, with rows and columns (Markdown) | Same |
| Figures | 17 found; only captions are indexed | Same |
| Headings | Levels from `do_pdf_heading_hierarchy`; running headers that repeat the title are filtered out | Same |

## Code layout

```
MCP client (agent) ──stdio/HTTP──▶ src/server.ts (13 tools, zod schemas, errors as isError)
                                  │
             ┌────────────────────┼─────────────────────────┐
             ▼                    ▼                         ▼
   papers/service.ts       kb/ingest.ts               kb/search.ts
   search, two-round       download / import,         FTS5 + sqlite-vec,
   lookups, OA, citations  license, parse, chunk,     RRF, kb/rerank.ts,
                           embed, store               short excerpts
             │                    │                         │
             ▼                    │                         ▼
   sources/*  (OpenAlex,          ├─▶ parsers/docling.ts ──HTTP──▶ docling-serve (Docker)
   S2, Crossref, Unpaywall,       ├─▶ parsers/{epub,jats,text}.ts
   arXiv) via http/httpClient     └─▶ kb/embeddings.ts (transformers.js | OpenAI-compatible | hash)
   (rate limit, backoff, cache)          kb/store.ts (SQLite: documents, chunks, chunks_fts, chunks_vec)
```

| Folder | Contents |
|---|---|
| `src/sources/` | One adapter per source behind the `PaperSource` interface (`search`, `lookup`, `citations`, `recommendations`). |
| `src/papers/` | ID normalization, merging (union-find on DOI/arXiv, unambiguous title linking), licenses, quality signals, orchestration. |
| `src/parsers/` | The `DocumentParser` interface, the Docling client (async API), EPUB, JATS XML and text/Markdown. |
| `src/kb/` | Chunking, embeddings, storage, ingestion, search, tags, deletion and the network guard. |
| `config/domains/` | Domain profiles: sources, arXiv categories, fields of study, venue aliases, example queries. |
| `eval/` | Evaluation questions and scripts (`search_papers` and knowledge base retrieval). |
| `scripts/` | E2E run, PDF report, re-embedding. |

**New domains:** create `config/domains/<name>.json` (see `sports-science.json`). It becomes selectable with `profile` in
`search_papers` after a restart; `DOMAIN_PROFILE` only decides the default. The `sources` field can turn off sources for
the profile (e.g. arXiv for fields that rarely publish there). `openalexFilter` is not set in the newer profiles, because
the filter codes could not be verified against OpenAlex when they were created.

**New kinds of source** (talks, blogs, source code): implement `PaperSource` for metadata and/or `DocumentParser`
for content, and register them in `src/sources/index.ts` or `src/app.ts`. The knowledge base already stores
`source_type`, `media_type` and free-form `metadata` per document, so new kinds do not need schema changes.

## Choices and reasons

**Docling rather than GROBID.** Docling was chosen because the test showed it gives formulas as LaTeX
(12/12 with formula enrichment), tables with structure, page numbers and heading levels per element, and handles HTML/DOCX
in addition to PDF, which suits later kinds of source. GROBID is stronger on bibliographic references and TEI metadata,
but does not give LaTeX for formulas and is weaker on tables. References are fetched from Semantic Scholar/OpenAlex
via `get_citations` anyway, so that matters less here. GROBID was not run in this version; the comparison is based on
the documentation. Docling's downside is speed on CPU with formula enrichment.

**No ready-made quality score.** See [Quality signals](#quality-signals).

**SQLite + FTS5 + sqlite-vec.** One file, no server, transactions across text, keyword index and vectors.
Reciprocal rank fusion combines BM25 and cosine distance without having to calibrate the scales.

**A local, multilingual embedding model** (`multilingual-e5-small`, 384 dimensions, ~120 MB) via transformers.js:
no extra service, no API key, and questions in other languages find English texts. The package is large (onnxruntime),
so it is an optional dependency. Ollama or other OpenAI-compatible endpoints can be used instead.

**PaperQA2 was not reused.** It is a Python library that answers questions with an LLM (requiring an LLM key or local
model for every query) and has no MCP server. This server delivers sources and excerpts that the agent reasons over itself.
Ideas were borrowed: chunk-level citations with pages, metadata from Crossref/Semantic Scholar and retraction checks.

**Existing MCPs for Semantic Scholar/papers were not reused.**
`openags/paper-search-mcp` (Python, many sources) and `paper-search-mcp-nodejs` have optional Sci-Hub support, which goes
against the requirements. `blazickjp/arxiv-mcp-server` and `semantic-scholar-fastmcp-mcp-server` cover one source each. None
of them merges on DOI across sources, shows the signals we need or has a local knowledge base. Each source adapter here is
around 100–200 lines. OpenAlex has its own hosted MCP (`https://mcp.openalex.org/mcp`) that can be used in addition.

## Testing and evaluation

**Unit tests** (Vitest) run without an external network; the global `fetch` is blocked in the test setup (some tests use
local sockets on 127.0.0.1), and all API responses are synthetic fixtures shaped after real responses (`test/fixtures/`).
No copyrighted full text is in the repository. Some synthetic test documents are in Norwegian on purpose, to test
multilingual search and the rejection of non-ASCII tags.

```bash
npm test
```

Covers merging, quality signals, licenses, source mapping, HTTP (backoff, Retry-After, cache, pausing a source),
Docling parsing and fallback, EPUB and DRM, chunking, indexing and duplicates, hybrid search, tags, deletion, download
rules (shadow libraries, robots.txt, logins), the network guard (local addresses, redirects, DNS rebinding against a real
socket), secrets from files, the HTTP transport (token, Host/Origin, concurrent sessions) and the MCP protocol (client
and server in memory).

**End to end** against real services and the built server over stdio (requires network access and Docling):

```bash
npm run build && npm run e2e
```

**Evaluation:** `eval/questions/realtime-rendering.json` has 19 questions about real-time rendering. The script runs
`search_papers` for each question, shows the hits and which APIs answered, and checks whether known, verified sources
(`knownSources`) are among the hits. There is no answer key: `knownSources` are papers with DOIs that were looked up
and checked against Crossref/DataCite, and three questions have no reference because we do not have a verified one.

```bash
npm run eval
```

```bash
npm run eval -- --kb --only gaussian-splatting
```

**Knowledge base retrieval:** `eval/questions/kb-retrieval.json` is a fixed corpus of CC BY arXiv papers (pinned
versions, only IDs and licenses in the repository) and questions with the expected sections and pages, in English and
Norwegian, plus questions the corpus does not cover. The script checks every license via OAI-PMH, indexes the papers
into a separate knowledge base (`data/eval-kb`, kept between runs), and reports recall@1, recall@5, MRR and the top
vector similarity for covered and uncovered questions. Docling runs without formula enrichment unless `--formulas` is
given. Requires network access and Docling. After changes to parsing, chunking, chunk context or the embedding model, use `--reingest`:
it empties the eval knowledge base and builds it again. `--data-dir` picks another folder (never the regular knowledge
base). The run warns when the index was built with other settings, another Docling version, other code in `src/` or other dependencies.

```bash
npm run eval:kb
npm run eval:kb -- --reingest
RERANK_ENABLED=false npm run eval:kb          # without re-ranking (the baseline)
RERANK_MODEL=Xenova/bge-reranker-base RERANK_DTYPE=q8 npm run eval:kb   # another cross-encoder
```

`eval:kb` also reports the cross-encoder score of the top hit for covered and uncovered questions, and the time per
search. **Re-ranking cost** (time per search and memory, in-process against the eval index):

```bash
npm run rerank-bench
/usr/bin/time -l npm run rerank-bench -- --candidates 50   # macOS; on Linux: /usr/bin/time -v
```

**PDF report** for an openly licensed arXiv paper (checks the license via OAI-PMH and aborts if it is not open):

```bash
npm run pdf-report -- --arxiv 2308.04079 --mode both
```

Results from the runs in this environment are in [docs/evaluation.md](docs/evaluation.md).

## Known weaknesses

- **Keys and email decide the coverage.** Without `OPENALEX_API_KEY`, OpenAlex is unavailable in practice (a shared daily budget per IP). Without `SEMANTIC_SCHOLAR_API_KEY`, Semantic Scholar often gives 429. Without `CONTACT_EMAIL`, Unpaywall is off. The server then works with Crossref and arXiv, but with fewer signals, no "cited by" and worse search: Crossref search is lexical across the whole registry and noisy (dictionaries, other fields), and Eurographics papers with DataCite DOIs are not there. See [docs/evaluation.md](docs/evaluation.md).
- **Search ranking** is reciprocal rank fusion over the sources' own rankings. There is no relevance model of its own, so hits only one source found are ranked as that source ranked them.
- **The venue filter** is applied after merging (the sources support it differently) and is a substring match with aliases from the domain profile. It can give fewer hits than `limit`, and the aliases are heuristics.
- **Merging** without a DOI uses the title (+ year ±1) and only links when it is unambiguous. Different versions with different titles are not merged.
- **The code/data signal** is only based on links in metadata. It says nothing about the quality of the code.
- **Docling on CPU is slow** with formula enrichment (about 30–40 s per page in the test). Ingestion runs in the background, so client timeouts no longer stop it, but a long book can still hit `DOCLING_TIMEOUT_S`. Formula LaTeX can have small errors (e.g. "w i t h" for the word "with").
- **Figures:** only captions are indexed, not the contents of figures or diagrams.
- **Scanned PDFs** require `DOCLING_OCR=true` and are not tested.
- **Sentence splitting and stemming** are made for English; Norwegian documents work, but the chunking is coarser.
- **Rate limiting** applies per server process. Several concurrent processes do not share quotas.
- **robots.txt parsing** is simple (prefixes and `*`/`$`), but covers common rules.
- **Vector search always returns the closest text**, even when the knowledge base does not cover the question. There is no relevance threshold; use `rerank`, `vectorSimilarity` and the note in the response as hints. The `rerank` score separates covered from uncovered questions much better than `vectorSimilarity` in the eval, but not perfectly, and worst for Norwegian questions, so it is not used to filter.
- **Short excerpts** do not stop someone from assembling a lot of text through many searches; the limit is a courtesy, not a barrier.
- **HTTP mode has one static token** and no OAuth or users. Whoever has the token can search and add to the knowledge base. Rotate the token if it may have leaked.
- **Bot check detection is heuristic.** Unknown challenge types with a lot of text may slip through, and very short, real HTML pages (under 500 characters) are rejected.
- **The profiles for sports, frontend, AI agents and sewing are drafts.** Venue aliases and Semantic Scholar fields of study are best guesses and not evaluated.
- **EPUB:** XHTML that is not valid XML is parsed as well as possible (with a warning) instead of being rejected, as long as it is
  text. Roman numerals in page lists are not used as page numbers. The watermark filter is heuristic and can miss both ways.
- **PDF DRM** is detected from the encryption dictionary. PDFs with a user password stop in Docling with an error, not with a DRM message.
- **Embedding model:** switching models requires `npm run kb:reembed`. So does an update that changes the chunk context.

## License

MIT, see [LICENSE](LICENSE).

Shelf downloads third-party software and models at runtime that have their own licenses, among them Docling and
docling-serve (MIT), the Docling models (Apache 2.0 / CDLA-Permissive-2.0), `intfloat/multilingual-e5-small` (MIT)
and `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1` (Apache 2.0, trained on mMARCO, a translation of MS MARCO). None of
them are included in this repository.
