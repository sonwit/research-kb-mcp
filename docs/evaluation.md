# Evaluation and test runs

Run on 2 November 2026 in a cloud sandbox (Linux, Node 22.23, Docker, CPU only). Outbound traffic went through a shared
proxy, so all API requests came from an IP address shared with others.

## Preconditions in this environment

| | Status | Consequence |
|---|---|---|
| `OPENALEX_API_KEY` | not set | OpenAlex answered 429: the shared daily budget for the IP was used up ("resets at midnight UTC"). The server paused the source until midnight UTC. |
| `SEMANTIC_SCHOLAR_API_KEY` | not set | Semantic Scholar answered 429 on every request (shared pool). |
| `CONTACT_EMAIL` | not set | Unpaywall was skipped; Crossref in the public pool. The user's email was deliberately not used without consent. |
| Crossref | available | Public pool (1 search/s per IP). Answered 429 in parts of eval run 2, probably because of the shared IP. |
| arXiv | available | API, OAI-PMH and PDF worked. |
| Docling | available | `docker compose up -d docling` (CPU image v1.38.2, formula model downloaded). |
| Embedding model | available | `Xenova/multilingual-e5-small` downloaded (~130 MB). |

In the cloud sandbox OpenAlex, Semantic Scholar and Unpaywall were therefore only tested against synthetic fixtures.
The error handling for them (429, pausing, isolation) was verified live. With keys they were tested on the home server on
11 November (see [The home server](#the-home-server-11-november-2026)).

## Unit tests

`npm test`: 177 tests in 12 files, all green, without an external network (the global `fetch` is blocked; tests of the
HTTP transport and IP pinning use local sockets). `npm run typecheck` and `npm run build` are green too.

## End to end (`npm run e2e`)

The built server started as a separate process over stdio and was called with the MCP client from the SDK. Run twice;
bugs found in the first run were fixed between the runs. The second run, with an empty knowledge base:

| Step | Result | Time |
|---|---|---|
| Start and list tools | 7 tools | – |
| `search_papers` "3D Gaussian splatting real-time radiance field rendering" | 5 hits, no. 1 is Kerbl et al. 2023 merged from Crossref and arXiv (DOI 10.1145/3592433). OpenAlex and Semantic Scholar: `error` (429), Unpaywall: `skipped`. | 7.5 s |
| `get_paper arXiv:2308.04079` | Publisher DOI found via an unambiguous title search in Crossref. Signals: citations (Crossref), citations per year, venue, retraction `no_notice_found`. `influentialCitations` missing with the reason "source unavailable: Semantic Scholar". | 2.1 s |
| `find_open_access` | arXiv PDF, license CC BY 4.0 (`open`) from OAI-PMH. Note that Unpaywall was not checked. | < 1 s (cache) |
| `ingest_document { paperId }` | Found the PDF itself, respected robots.txt, parsed with Docling (formulas as LaTeX 12/12, 9 tables, 17 figure captions), 85 chunks, license `cc-by` from the OA lookup. | 404 s |
| `search_knowledge` (English) "how are 3D Gaussians projected to screen space and sorted for alpha blending" | Hybrid. Hit 1: the section on sorting with GPU Radix sort, p. 6, "6 Fast differentiable rasterizer for Gaussians". | < 0.1 s |
| `search_knowledge` (Norwegian) "hvordan styres tettheten av gaussene under optimeringen" ("how is the density of the Gaussians controlled during optimization") | Hybrid. Hits 1 and 2 from "5.2 Adaptive Control of Gaussians", pp. 5–6; hit 3 from the algorithm in appendix B. | < 0.1 s |
| `list_documents` | 1 document, `cc-by (open)`, time, vector index given. | – |
| `get_citations` (citations) | **Failed**: requires Semantic Scholar or OpenAlex, both 429. The response said clearly that no source was available. | 5.6 s |
| `get_citations` (references) | 5 of 61 references from the publisher's reference list in Crossref, with `nextOffset`. | < 0.1 s |

The citation format at the time was Norwegian; it is English now. Example of a citation from `search_knowledge` today:

> Kerbl et al. (2023). “3D Gaussian Splatting for Real-Time Radiance Field Rendering”. p. 6, section “6 FAST DIFFERENTIABLE
> RASTERIZER FOR GAUSSIANS”. https://doi.org/10.1145/3592433.

### Bugs found in E2E and fixed

- Crossref search returned supplements (type `component`, e.g. an `.mp4`) as papers → filtered out.
- `get_paper` on an arXiv ID did not find the publisher DOI when S2/OpenAlex were down → unambiguous title search in Crossref (title + year).
- A running page header "Title • 7" was parsed as a heading and polluted the section path → filtered.
- `get_citations` had no fallback without keys → Crossref's reference list is used for `references`.
- Repeated 429s from Semantic Scholar led to new retries on every request → the source is paused for 60 s.

## Search evaluation (`npm run eval`)

19 questions about real-time rendering (`eval/questions/realtime-rendering.json`), 17 known sources with verified DOIs.
Measure: whether the known source is in the top 10 of `search_papers`. This measures retrieval, not answer quality. In
all runs only **Crossref and arXiv** were available.

| Run | Change | Known sources in the top 10 | Note |
|---|---|---|---|
| 1 | First version | 10/17 | arXiv gave 0 hits for 13 of 19 questions because every word had to be present. |
| 2 | arXiv fallback with OR search | 5/17 | Crossref answered 429 for 12 of 19 questions (pause). Not comparable. |
| 3 | Partial arXiv hits ranked lower, 4 s pause between questions | 8/17 | Crossref answered 429 from question 8 onwards (9 of 19). arXiv answered all. |

Per question. The number is the position in the top 10, "–" means not found, "(CR down)" means Crossref answered 429.

| Question | Known source | Run 1 | Run 3 |
|---|---|---|---|
| taa | A Survey of Temporal Antialiasing Techniques (2020) | – | – |
| svgf | Spatiotemporal variance-guided filtering (2017) | 1 | 4 |
| restir | Spatiotemporal reservoir resampling … (2020) | 1 | 1 |
| gaussian-splatting | 3D Gaussian Splatting … (2023) | 1 | 1 |
| pcss | Percentage-closer soft shadows (2005) | 1 | 1 |
| vsm | Variance shadow maps (2006) | 3 | 3 |
| vsm | Moment shadow mapping (2015) | – | – |
| probes-gi | Real-time GI using precomputed light field probes (2017) | 2 | 2 |
| neural-supersampling | Neural supersampling for real-time rendering (2020) | 1 | – (CR down) |
| neural-radiance-cache | Real-time neural radiance caching for path tracing (2021) | 1 | 1 (CR down, found via arXiv) |
| clustered-shading | Clustered Deferred and Forward Shading (2012, DataCite) | – | – (CR down) |
| oit | Stochastic transparency (2010) | – | – (CR down) |
| microfacet | Microfacet Models for Refraction … (2007, DataCite) | – | – (CR down) |
| hiz | Hierarchical Z-buffer visibility (1993) | – | – (CR down) |
| instant-ngp | Instant neural graphics primitives … (2022) | 1 | 1 (CR down, found via arXiv) |
| sky-atmosphere | A Scalable and Production Ready Sky and Atmosphere … (2020) | 1 | – (CR down) |
| bvh-construction | Maximizing Parallelism in the Construction of BVHs … (2012, DataCite) | – | – (CR down) |
| ssao, virtual-geometry, volumetric-fog | no verified reference | – | – |

On the seven questions where Crossref answered in both runs, retrieval is the same (6 of 8 known sources). SVGF dropped
from no. 1 to no. 4 because relevant arXiv papers on denoising now come along. In run 3 two known sources were found via
arXiv alone while Crossref was down, which run 1 could not do (arXiv gave 0 hits there).

Run 3 also ran `search_knowledge` for every question against a knowledge base with one document (the 3DGS paper). Every
question got three excerpts, including those that are not about Gaussian splatting. That is how vector search works (the
closest text is always returned). Since then the response shows `vectorSimilarity` per hit and a note when no hits contain
the search terms. Measured with `multilingual-e5-small` on the same knowledge base:

| Question | Relevant? | Mode | Similarity top 3 |
|---|---|---|---|
| "how are Gaussians sorted for alpha blending" | yes | hybrid | 0.89 / 0.88 / 0.88 |
| "hvordan styres tettheten av gaussene" (Norwegian: how is the density of the Gaussians controlled) | yes | vector (Norwegian) | 0.83 / 0.83 / 0.83 |
| "temporal anti-aliasing ghosting history rejection" | no | hybrid | 0.85 / 0.84 / 0.84 |
| "hvordan fungerer skyggekart med kaskader" (Norwegian: how do cascaded shadow maps work) | no | vector (Norwegian) | 0.79 / 0.78 / 0.78 |

The similarity separates relevant from irrelevant within the same language, but the margin is small, and a fixed
threshold would be fragile. That is why the number is shown as a hint instead of being used to filter.

### Observations

- **Without OpenAlex and Semantic Scholar the search is weak.** Crossref's `query.bibliographic` searches lexically across
  the whole registry, so general words give noise: dictionary entries ("anti-aliasing, n."), MR physics ("ghosting"),
  computer architecture ("branch history table"). The domain filter only works on arXiv (categories) and Semantic Scholar
  (fields of study).
- **Eurographics papers** (DOI 10.2312/…, registered in DataCite) are not in Crossref. The three known sources of this
  kind were never found. OpenAlex indexes them, so they should show up with a key – not verified.
- **Older and canonical papers** (Hierarchical Z-buffer 1993) drown in newer hits without citation-based ranking.
- **arXiv** gives relevant, newer hits within cs.GR/cs.CV, but many canonical real-time papers (SIGGRAPH/I3D/HPG before
  about 2018) are not on arXiv.

Recommendation: set `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY` and `CONTACT_EMAIL` and run the evaluation again.
The expectation is better hits, but that has not been measured.

## Knowledge base retrieval (`npm run eval:kb`, 7 December 2026)

A fixed retrieval eval for `search_knowledge`, the baseline that later changes (re-ranking, context in chunks, embedding
model, chunking, relevance threshold) are measured against.

**Corpus.** Six arXiv papers on real-time rendering, all CC BY 4.0 according to arXiv OAI-PMH on 7 December 2026, pinned
to one version each: 3D Gaussian Splatting (2308.04079v1), 2D Gaussian Splatting (2403.17888v3), Neural Shadow Mapping
(2301.05262v1), Fast Real-Time Shading for Polygonal Hair (2302.06468v1), Software Rasterization of 2 Billion Points
(2204.01287v1) and Photon Field Networks (2304.07338v1). Two Gaussian splatting papers are included on purpose, so the
search has to pick the right paper among similar ones. Only IDs and licenses are in `eval/questions/kb-retrieval.json`.
Every run checks the licenses again via OAI-PMH before it fetches anything, and stops unless they are CC BY or CC0.

**Questions.** 39: 32 with an expected paper (23 English, 9 Norwegian) and 7 the corpus does not cover (5 nearby
rendering topics such as TAA, ReSTIR and cascaded shadow maps, one about virtual texturing, one off-topic). For each
covered question the file lists the places in the paper that answer it, as pairs of innermost section heading and pages.
The list is not exhaustive: some appendix algorithms and figure captions that also touch the answer are not included. The pairs were written from the parsed sections and pages. After the first run
two questions got a supplement section that answers them directly (`nsm-perturb`: "2 Temporal loss", p. 10;
`nsm-features`: "1 Feature engineering", p. 10), and `2dgs-mesh` got "6.3 Ablations", p. 7, after the review. The run warns if an expected location no longer exists in the index,
for example after a change to parsing or chunking.

**Measures.** A hit is relevant when it is from the expected paper and matches one of the pairs: its innermost heading
is the expected one (numbering, case and spaces ignored; parent headings do not count) and its pages overlap the pair's
pages. recall@k is the share of covered questions with a relevant hit in the top k, and MRR uses the top 10
(`limit: 10`). "Right paper @1" is the share where the top hit is from the expected paper. For the threshold the measure
is the cosine similarity of the nearest chunk in the whole index (raw vector search, top 1), so it does not move when
fusion or re-ranking changes.

**Setup.** MacBook Pro (Apple M5 Pro, macOS 27.2), Node 26.13, `src/` as in `main` at 89b476d.
docling-serve 1.38.2 (docling 2.142.1, CPU image in OrbStack). Embeddings `Xenova/multilingual-e5-small`
(transformers), `CHUNK_TARGET_CHARS=1200` and `CHUNK_OVERLAP_CHARS=150`. The eval runs Docling **without formula
enrichment** (`DOCLING_FORMULA_ENRICHMENT=false`, turned on with `--formulas`). With enrichment the formula model ran at
0.5 tokens/s (about 108 s per formula) on this machine. The 3DGS paper took 1443 s, and 2DGS hit the 1800 s Docling
timeout. Without enrichment, formulas are kept as plain text ("formula, not decoded"), which differs from the server's
default. For 3DGS this gives 83 chunks instead of 85.

**Ingest** (measured). 6 papers, 71 pages and 360 chunks, indexed from an empty knowledge base and an empty HTTP cache.
The time runs from the call to `ingest_document` until the document is indexed: OA/license lookup, download, Docling,
chunking and embeddings. It was 164 s, 160 s and 159 s in three clean builds. The slowest paper was 3DGS at
57 to 61 s.

**Baseline** (measured, top 10):

| Questions | n | recall@1 | recall@5 | MRR | right paper @1 |
|---|---|---|---|---|---|
| All with coverage | 32 | 0.63 | 0.84 | 0.72 | 0.91 |
| English | 23 | 0.74 | 0.87 | 0.80 | 0.96 |
| Norwegian | 9 | 0.33 | 0.78 | 0.52 | 0.78 |

| Top vector similarity | n | min | median | max |
|---|---|---|---|---|
| With coverage | 32 | 0.784 | 0.879 | 0.911 |
| Without coverage | 7 | 0.778 | 0.851 | 0.858 |

| Without coverage | Question | Top vector similarity | Hits with search terms |
|---|---|---|---|
| none-taa | How does temporal anti-aliasing reject stale history samples to avoid ghosting? | 0.858 | 9 |
| none-restir | How does ReSTIR use reservoir resampling to sample thousands of dynamic lights? | 0.858 | 8 |
| none-csm | Hvordan fungerer kaskaderte skyggekart for store utendørsscener? | 0.778 | 6 |
| none-clustered | How does clustered forward shading assign lights to view-space clusters? | 0.856 | 10 |
| none-bvh | Hvordan bygges en BVH raskt på GPU for strålesporing? | 0.824 | 10 |
| none-virtual-texturing | How does virtual texturing stream texture pages on demand? | 0.851 | 9 |
| none-sourdough | How do you bake sourdough bread with a crispy crust? | 0.797 | 3 |

**Stability** (measured). The index was built three times from an empty folder with `--reingest`. All builds gave the
same chunk counts, the same rank and similarity for every question, and identical tables. Runs on the kept index gave
the same again. Differences between runs therefore come from changes to parsing, chunking, embeddings or search, or from
a new Docling version. The run stores the settings, the Docling version, the git tree hash of `src/` and a hash of
`package-lock.json` next to the index, and warns when they change.

**What the baseline shows:**

- The right paper is almost always found: it is no. 1 for 29 of 32 questions (0.91). The right section is no. 1 for
  only 20 of 32 (0.63). Five covered questions have no relevant hit in the top 10: `2dgs-ray-splat`,
  `2dgs-degenerate`, `2dgs-mesh`, `nsm-features` and `nsm-limitations`.
- `search_knowledge` returns at most three excerpts per document. In all five misses, the expected paper fills its three
  slots with other sections, so the right section cannot appear further down the list. The cap is likely
  part of why recall@5 is not higher, and it will limit re-ranking too unless re-ranking happens before the cap. That
  the paper's slots are full is measured. Whether the right section would make the top 5 without the cap is not.
- Norwegian questions are clearly weaker: recall@1 is 0.33 against 0.74 for English. Six of the nine still match some
  English terms (names, abbreviations such as VR, SH or GPU). The three with no keyword hits at all (`gs-warmup`,
  `nsm-limitations` and `pf-target-encoding`) come out at no. 3, miss and no. 3.
- A fixed similarity threshold does not separate covered from uncovered questions. The highest uncovered value (0.858)
  is at or above the top similarity of 10 of the 32 covered questions, including 8 of the 9 Norwegian ones. A threshold
  of 0.80 removes 1 covered question and only 2 of the 7 uncovered ones. Keyword hits do not separate them either: the
  uncovered rendering questions get 6 to 10 hits that contain search terms.

Run it again with `npm run eval:kb`, which keeps the index in `data/eval-kb`. After changes to parsing, chunking or
embeddings, use `npm run eval:kb -- --reingest`, which empties the eval index and builds it again.

### Re-ranking (8 December 2026)

`search_knowledge` now re-ranks the best hybrid hits with a local cross-encoder before the cap of three excerpts per
document (see the README). Measured with the same eval, index, questions and scoring as the baseline above, which is
kept as it was.

**Setup.** Same MacBook Pro (Apple M5 Pro, 18 cores, macOS 27.2), Node 26.13, `@huggingface/transformers` 4.3.2, the
eval index from 7 December (not rebuilt: re-ranking does not change parsing, chunking or embeddings). Top 10, as in the
baseline. Docling was not running, so the setup check reported its version as unknown; it is not used when the index
exists. The cross-encoder reads title, section path and chunk text, cut at 512 tokens. With `RERANK_ENABLED=false` the
eval gives exactly the baseline tables again (measured on the final code).

**Models tried** (measured, 30 candidates each, all multilingual cross-encoders with ONNX weights):

| Model | Weights | recall@1 | recall@5 | MRR | Norwegian recall@1 | Covered at or below the highest uncovered score | Median time per search | Process RSS, peak |
|---|---|---|---|---|---|---|---|---|
| Baseline (no re-ranking) | | 0.63 | 0.84 | 0.72 | 0.33 | 10 of 32 (vector similarity 0.858) | 5 ms | |
| `Xenova/bge-reranker-base` | q8 | 0.69 | 0.91 | 0.79 | 0.44 | 4 of 32 (0.039) | 1.37 s | 2.07 GB |
| `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1` | fp32 | 0.84 | 0.97 | 0.89 | 0.67 | 2 of 32 (0.612) | 0.58 s | 2.56 GB |
| `onnx-community/bge-reranker-v2-m3-ONNX` | q8 | 0.88 | 0.94 | 0.91 | 0.78 | 1 of 32 (0.061) | 3.97 s | 3.19 GB |
| `jinaai/jina-reranker-v2-base-multilingual` | q8 | did not load: "Unsupported model type" in transformers.js 4.3.2 | | | | | | |
| `onnx-community/gte-multilingual-reranker-base` | q8 | did not load: "Unsupported model type: new" | | | | | | |

Time is the median `search_knowledge` call over MCP in the eval. Peak RSS is `/usr/bin/time -l` for the whole
benchmark process (`npm run rerank-bench`, 30 candidates), which also holds the embedding model, so it is not the
cross-encoder alone. It varies between runs: a second run of the mmarco model gave 2.40 GB. The two models that did not
load gave exactly the baseline numbers in the eval, because search falls back to the hybrid order; the eval now warns
when that happens.

**Choice: `mmarco-mMiniLMv2-L12-H384-v1`** (Apache 2.0), mainly for time. bge-reranker-v2-m3 is a little better on
recall@1 (one question), Norwegian (two questions), MRR and separation of uncovered questions, and one question worse
on recall@5. With 32 and 9 questions these differences are small, while v2-m3 takes about seven times as long per
search (4 s on the laptop) and needs more memory. If the server turns out fast enough, v2-m3 is the candidate to try
(`RERANK_MODEL=onnx-community/bge-reranker-v2-m3-ONNX RERANK_DTYPE=q8`). bge-reranker-base is clearly weaker on this
corpus and slower than mmarco. The mmarco model is trained on machine translated
MS MARCO; it only publishes fp32 weights under the names transformers.js loads, which is why it uses more memory than
the smaller q8 model.

**Number of candidates** (measured, mmarco model, `RERANK_CANDIDATES`):

| Candidates | recall@1 | recall@5 | MRR | Norwegian recall@1 | Covered at or below the highest uncovered score | Median time per search |
|---|---|---|---|---|---|---|
| 10 | 0.88 | 0.97 | 0.91 | 0.67 | 2 of 32 (0.534) | 0.19 s |
| 20 | 0.84 | 0.97 | 0.90 | 0.67 | 2 of 32 (0.612) | 0.40 s |
| 30 | 0.84 | 0.97 | 0.89 | 0.67 | 2 of 32 (0.612) | 0.58 s |
| 50 | 0.84 | 0.97 | 0.89 | 0.67 | 2 of 32 (0.612) | 0.94 s |
| 100 | 0.84 | 0.97 | 0.89 | 0.67 | 3 of 32 (0.813) | 1.92 s |

From 20 candidates on, the same questions are found; more candidates only cost time, about linearly. The first run
at 100 was in fact capped at 50 to 91 candidates, because each retriever only fetched 50 hits. The search now fetches
at least as many hits as it re-ranks, and the 100 row is from a run after that fix. 10 gets one more question at
no. 1 (`2dgs-ray-splat`), because the chunk the model wrongly prefers at 20 is not among the first 10. That is one
question, so it is not read as a real gain, and 10 is the eval's own `limit`, so it would not re-rank more than is
returned. The default is **20**, and the code never re-ranks fewer hits than the search's `limit` (at most 20).

**Result with the defaults** (measured, mmarco, 20 candidates, top 10):

| Questions | n | recall@1 | recall@5 | MRR | right paper @1 |
|---|---|---|---|---|---|
| All with coverage | 32 | 0.84 (baseline 0.63) | 0.97 (0.84) | 0.90 (0.72) | 1.00 (0.91) |
| English | 23 | 0.91 (0.74) | 0.96 (0.87) | 0.93 (0.80) | 1.00 (0.96) |
| Norwegian | 9 | 0.67 (0.33) | 1.00 (0.78) | 0.81 (0.52) | 1.00 (0.78) |

| Top re-rank score | n | min | median | max |
|---|---|---|---|---|
| With coverage | 32 | 0.314 | 0.994 | 1.000 |
| Without coverage | 7 | 0.002 | 0.033 | 0.612 |

| Without coverage | Top vector similarity | Top re-rank score |
|---|---|---|
| none-taa | 0.858 | 0.132 |
| none-restir | 0.858 | 0.067 |
| none-csm | 0.778 | 0.033 |
| none-clustered | 0.856 | 0.022 |
| none-bvh | 0.824 | 0.612 |
| none-virtual-texturing | 0.851 | 0.002 |
| none-sourdough | 0.797 | 0.004 |

Three runs with the same settings (two of them after the final code changes) gave identical tables.

**What re-ranking shows:**

- Re-ranking before the per-document cap solves what the baseline pointed at. Of the five covered questions with no
  relevant hit in the baseline top 10, four are now found: `2dgs-ray-splat` (no. 2), `2dgs-degenerate` (no. 1),
  `2dgs-mesh` (no. 3) and `nsm-limitations` (no. 1). `nsm-features` is still missed: the right paper is no. 1, but its
  top hits are from "3 Overview" instead of the supplement section the answer key lists.
- Re-ranking also moves two covered questions down from no. 1 to no. 2, both Norwegian: `nsm-penumbra` and `pts-vr`.
  For both, the model puts another section of the right paper first and gives them the lowest scores among covered
  questions (0.314 and 0.527).
- Norwegian improves most: recall@1 from 0.33 to 0.67 and recall@5 from 0.78 to 1.00. The three Norwegian questions
  with no keyword hits (`gs-warmup`, `nsm-limitations`, `pf-target-encoding`) are all at no. 1 now. Norwegian is still
  weaker than English at no. 1 (0.67 against 0.91).
- The right paper is no. 1 for all 32 covered questions (0.91 before).
- **The re-rank score separates coverage far better than vector similarity, but not perfectly.** The highest score for
  an uncovered question is 0.612 (`none-bvh`, Norwegian, about GPU BVH building, which shares words such as GPU and
  ray tracing with the corpus). Two covered questions are at or below it, both Norwegian: `nsm-penumbra` (0.314) and
  `pts-vr` (0.527). With vector similarity 10 of 32 were at or below the highest uncovered value. The other six
  uncovered questions are at 0.132 or lower, and 30 of 32 covered ones are above 0.6. A threshold of about 0.2 would
  have dropped six of seven uncovered questions and no covered ones in this set, but with 7 uncovered and 9 Norwegian
  questions that is too little data to fix a threshold, and the misses are in Norwegian. So the score is shown per hit
  (`score.rerank`) and is not used to filter.

**Cost on CPU** (measured on the laptop, `npm run rerank-bench`, defaults, 117 searches after warm-up):

- Time per search: median 408 ms, p90 504 ms, max 549 ms, against 4 ms without re-ranking. Over MCP in the eval:
  median 398 ms, p90 501 ms. The first search after start loads the model (0.8 s from disk; the first download of
  about 470 MB took most of 34 s here).
- CPU: onnxruntime uses many cores per search. The benchmark used 443 s of CPU time in 50 s (measured). From that we
  infer, without measuring it, that searches at the same time will compete for the cores and each take longer.
- Memory: process RSS was 0.72 GB before the cross-encoder was loaded (with the embedding model), 2.15 GB after loading
  and the first search, and 2.37 GB after all searches. Peak for the whole process was 2.49 GB (`/usr/bin/time -l`).
  The cross-encoder therefore adds about 1.4 to 1.8 GB, more than the 470 MB of weights. That the rest is onnxruntime's
  working memory for batches of 8 pairs of up to 512 tokens is likely, but not measured.

**Not measured:** time and memory on the server (16 x86 cores, no GPU). The laptop's cores are faster per core, so a
search on the server is expected to take longer than 0.4 s, but how much is a guess until it is measured there with
`npm run rerank-bench`. Not measured either: several searches at the same time, other `RERANK_MAX_LENGTH` values, or a
quantized version of the chosen model.

## Norwegian questions (8 December 2026)

Why Norwegian questions score lower than English ones in `search_knowledge`, measured part by part against the eval
index from the baseline above (same 6 papers and 360 chunks, same machine, `src/` unchanged). The measurements ran
in-process with the same fusion as the server (reciprocal rank fusion with K = 60, at most three hits per document,
`limit: 10`). There are 9 Norwegian and 23 English questions, so one Norwegian question moves recall@1 by 0.11; a
change of one question is treated as noise throughout. Numbers are recall@1 / recall@5 / MRR / right paper @1.

**Part by part** (measured, stored `multilingual-e5-small` vectors):

| Variant | English | Norwegian |
|---|---|---|
| Hybrid (baseline) | 0.74 / 0.87 / 0.80 / 0.96 | 0.33 / 0.78 / 0.52 / 0.78 |
| Keywords only | 0.70 / 0.91 / 0.80 / 1.00 | 0.33 / 0.56 / 0.44 / 0.56 |
| Vectors only (`query: ` prefix, as today) | 0.65 / 0.87 / 0.75 / 0.91 | 0.22 / 0.67 / 0.41 / 0.89 |
| Vectors only, no prefix | 0.70 / 0.87 / 0.78 / 0.91 | 0.22 / 0.78 / 0.42 / 0.89 |
| Vectors only, `passage: ` prefix on the question | 0.65 / 0.87 / 0.75 / 0.96 | 0.22 / 0.22 / 0.25 / 0.78 |
| Norwegian questions translated to English by hand, hybrid | – | 0.78 / 0.89 / 0.83 / 1.00 |
| Translated, keywords only | – | 0.78 / 0.89 / 0.83 / 1.00 |
| Translated, vectors only | – | 0.56 / 0.78 / 0.67 / 1.00 |
| Norwegian vectors, translated keywords | – | 0.67 / 0.89 / 0.78 / 0.89 |
| Translated vectors, Norwegian keywords | – | 0.56 / 0.89 / 0.72 / 1.00 |

The hand translations are an upper bound, not something the server can do. They were written by someone who knew
the answer key, so their wording may sit closer to the papers than a real user's would, and the bound may be too high.
Derived from these rows: the gap comes mostly from the language of the question, not from harder questions, and the
keyword half loses most (recall@1 0.33 to 0.78 and recall@5 0.56 to 0.89 when translated, against 0.22 to 0.56 and
0.67 to 0.78 for vectors).

**Fusion weight** (measured, keyword weight in the fusion, vector weight 1):

| Keyword weight | Applied to | English | Norwegian |
|---|---|---|---|
| 0 (vectors only) | all | 0.65 / 0.87 / 0.75 / 0.91 | 0.22 / 0.67 / 0.41 / 0.89 |
| 0.25 | all | 0.74 / 0.87 / 0.80 / 1.00 | 0.33 / 0.67 / 0.46 / 0.78 |
| 0.5 | all | 0.70 / 0.87 / 0.78 / 1.00 | 0.33 / 0.67 / 0.44 / 0.78 |
| 0.75 | all | 0.70 / 0.91 / 0.78 / 1.00 | 0.33 / 0.67 / 0.44 / 0.78 |
| 1 (today) | all | 0.74 / 0.87 / 0.80 / 0.96 | 0.33 / 0.78 / 0.52 / 0.78 |
| 1.5 | all | as today | as today |
| 2 | Norwegian only | as today | 0.44 / 0.78 / 0.57 / 0.89 |
| 3 | Norwegian only | as today | 0.56 / 0.78 / 0.63 / 0.89 |
| 4 and 5 | Norwegian only | as today | 0.56 / 0.78 / 0.63 / 0.89 |
| 3 | all | 0.78 / 0.91 / 0.84 / 1.00 | 0.56 / 0.78 / 0.63 / 0.89 |

The gain from a higher Norwegian weight is two questions. `gs-memory` reaches no. 1 only through "store", which is
Norwegian for "large" but matches the English word. With "store" and the fragments described below removed from the
query, Norwegian at weight 1 drops to 0.22 / 0.67 / 0.41 / 0.78. From there weight 2 gives nothing and weight 3 gives
one question (`pts-morton`, through "Morton"). With `multilingual-e5-base` and `-large` (recomputed, see below), a
Norwegian weight from 1 to 3 changes nothing and 4 costs one question at rank 1. With the recomputed e5-small, weights
1.5 to 3 gain one question at rank 1 (`gs-memory`, through "store") and one in the top 5 (`pts-morton`). The real gain
is one question, at a weight just below where the
larger models get worse, so it was not taken in. A global weight of 3 gains one English question with the stored
e5-small but costs two (recall@1 0.91 to 0.83) with e5-base. A global weight is not about language and belongs with
the re-ranking work.

**What the numbers show:**

- **Lexical part.** The corpus is English, so Norwegian words have almost nothing to match. Of the terms left after stop
  words, only loan words matched for the right reason (GPU, Gaussian, splatting, 2D, SH, rendering, VR, Morton). The
  tokenizer also has a bug: it splits words on æ and ø ("være" becomes "re", which matched 8 chunks; "utendørsscener"
  becomes "utend" and "rsscener"), and the stop words "på" and "når" are never removed, because the tokenizer folds them
  to "pa" and "nar" before the stop list is checked. "må" is not on the stop list and becomes "ma", which matched 2
  chunks. These false matches currently help: `nsm-penumbra` drops from no. 1 to no. 2 and `gs-memory` drops out of the
  top 10 when they are removed.
- **Vector part.** The `query: ` prefix is already applied as e5 requires. Dropping it changes one question in each
  language (Norwegian recall@5, English recall@1), which is noise. `passage: ` on the question is clearly worse.
- **Fusion.** See above: no weight gains more than one question that false matches do not explain.

**Lexical changes, step by step** (measured, stored e5-small, hybrid, Norwegian; English was identical in every row,
with the same top 10 for every English question):

| Step | Norwegian |
|---|---|
| Today | 0.33 / 0.78 / 0.52 / 0.78 |
| Tokenizer fixed (æ and ø kept inside words, diacritics removed as in the FTS5 index), today's stop list | 0.22 / 0.78 / 0.44 / 0.67 |
| + language detection and a fuller Norwegian stop list, only for Norwegian questions | 0.22 / 0.67 / 0.41 / 0.78 |
| + Norwegian stem as an FTS5 prefix instead of the term (version 1) | 0.33 / 0.78 / 0.50 / 1.00 |

The fuller stop list is the Snowball Norwegian list plus common quantifiers such as "mye" and "store". Removing them
costs `gs-memory` its false match. The stemming is the Snowball Norwegian algorithm. It finds one real cross-language
match: "gaussene" becomes `"gauss"*` and matches "Gaussian", which moves `gs-warmup` from no. 3 to no. 1. Measured
against the fixed tokenizer, the stop list costs one question and stemming gains one at rank 1 and one in the top 5.

Two versions were measured across models, both with language detection that was right for all 39 questions.
Version 1 is the last row above: only the stem, as a prefix, when it has at least 4 letters. It also drops English
loan words in Norwegian questions whose porter stem is shorter than the Norwegian stem: "difference" is stored as
"differ", so `"differenc"*` finds nothing, while `"difference"` matches 55 chunks. This is an illustration, not a loss
observed among the 9 Norwegian questions. Version 2 keeps the exact term
and adds the stem as a prefix when it differs and has at least 5 letters. It counts a question as Norwegian only with
at least two Norwegian function words, or one and a letter æ, ø or å, so short English keyword queries such as
"min max depth" stay English. The code for both is on the branch `kb-norwegian-lexical-attempts` (not for merge), and
it gives the numbers below.

| Model | Today | Version 1 | Version 2 |
|---|---|---|---|
| e5-small, stored index | 0.33 / 0.78 / 0.52 / 0.78 | 0.33 / 0.78 / 0.50 / 1.00 | 0.33 / 0.67 / 0.48 / 0.78 |
| e5-small, recomputed | 0.33 / 0.67 / 0.46 / 0.89 | 0.33 / 0.67 / 0.43 / 1.00 | 0.33 / 0.56 / 0.41 / 0.89 |
| e5-base | 0.56 / 0.67 / 0.59 / 0.89 | 0.33 / 0.56 / 0.41 / 1.00 | 0.33 / 0.67 / 0.44 / 0.89 |
| e5-large | 0.78 / 0.78 / 0.78 / 1.00 | 0.67 / 0.89 / 0.78 / 1.00 | 0.78 / 0.89 / 0.81 / 1.00 |

The rule set before measuring version 2 was to keep a change only if Norwegian did not get worse with any of the three
models. Both versions get worse with e5-base, by two questions at rank 1. Part of the loss with e5-small is the false
matches. Against the fixed tokenizer (0.22 / 0.78 / 0.44 / 0.67) both versions are within one question at recall@1 and
recall@5, which is noise. Version 1 puts the right paper first for all 9 questions with every model. The tokenizer bug
is real and would
matter for Norwegian documents, but this corpus has none, so a fix cannot be shown to help here.

**Embedding model** (measured, not changed: a new model needs `npm run kb:reembed` on the server). Passages were
embedded in-process with title, section and text as ingest does (q8, CPU), and searched by brute-force cosine
similarity with today's keyword code and weight. Recomputing e5-small this way gives the same recall@1 as the stored
index, but a few ranks differ, from rounding at near ties (cosine similarity between stored and recomputed vectors was
0.9997 to 1.0 for 20 chunks), so compare rows within this table only.

| Model | Embedding 360 chunks | English vectors only | English hybrid | Norwegian vectors only | Norwegian hybrid |
|---|---|---|---|---|---|
| multilingual-e5-small (today) | 9 s | 0.65 / 0.87 / 0.76 / 0.91 | 0.74 / 0.91 / 0.81 / 0.96 | 0.22 / 0.67 / 0.39 / 0.89 | 0.33 / 0.67 / 0.46 / 0.89 |
| multilingual-e5-base | 17 to 38 s | 0.83 / 0.96 / 0.88 / 1.00 | 0.91 / 0.96 / 0.93 / 1.00 | 0.44 / 0.78 / 0.57 / 0.78 | 0.56 / 0.67 / 0.59 / 0.89 |
| multilingual-e5-large | 50 to 89 s | 0.78 / 0.96 / 0.86 / 0.96 | 0.78 / 0.96 / 0.87 / 0.96 | 0.78 / 0.89 / 0.83 / 1.00 | 0.78 / 0.78 / 0.78 / 1.00 |

Times varied between runs on the MacBook and say nothing about the server. Query time and memory use were not measured.

**Conclusion.** Both halves of the hybrid lose on Norwegian questions, the keyword half most. The keyword half
cannot be fixed without translation, because the corpus is English: with today's model and measured against the fixed
tokenizer, stemming and stop words move at most one question at recall@1 and recall@5. What can be fixed without
translation is in the embedding model: `multilingual-e5-large` brings Norwegian from vectors alone up to the
hand-translated questions (0.78 / 0.89 / 0.83) and does not make English worse. `multilingual-e5-base` is best for
English but closes only part of the Norwegian gap. No change to `src/` was made, because neither the lexical changes
nor a language-dependent weight improved Norwegian beyond noise and false matches with today's model, and the
lexical changes made it worse with e5-base.

Derived, not measured on the server: measure e5-large on the server's hardware and knowledge base before switching.
After a switch, measure the fusion weight and the lexical changes again: with e5-large the keyword part costs Norwegian
recall@5 (0.78 against 0.89 from vectors alone), and the second lexical version scored 0.78 / 0.89 / 0.81 there.
Fixing the æ/ø tokenizer bug needs an eval with Norwegian documents to be measured.

## Chunk context (8 December 2026)

What a chunk looks like to the index, measured against the baseline above. Only what is embedded and put in the
keyword index changes. Chunks, excerpts and citations stay the same, and so do search, fusion and the per-document cap.

**Before.** The baseline already embedded `title`, `section` and the text on separate lines, and the keyword index had
the title and section in their own FTS5 columns (BM25 weights 0.3 and 0.4). The text column had only the chunk text.

**Now** (`src/kb/chunkContext.ts`):

- Keyword index: `Title > 5 Optimization > 5.2 Adaptive Control`, a blank line, then the chunk text, all in the text
  column. The title and section columns are unchanged.
- Embedding: the same path, a blank line, up to 200 characters from the end of the previous chunk, the chunk, and up
  to 200 characters from the start of the next chunk. Neighbours are only used within the same section.
- A first heading that repeats the title is not repeated. In the corpus this affects the six Photon Field chunks
  whose section is the paper title.

**How it was measured.** Docling was not running, so the index was not built from the PDFs again. Context does not
change parsing or chunking, so the 360 stored chunks of the baseline index were used, and the keyword index and vectors
were rebuilt from them. That is what `npm run kb:reembed` does on a server. The variants were run with a throwaway
script that rebuilt a copy of the index and scored `searchKnowledge` in-process with `eval/kbMetrics.ts`. Run on the
untouched index, that script gave the baseline exactly. The chosen variant was then built with the code in this change
(`kb:reembed` on a copy of `data/eval-kb`) and measured with `npm run eval:kb -- --data-dir <copy>`, which gave the same
numbers as the script. Same machine, model and settings as the baseline.

**Batching matters** (measured). With the quantized local model, a vector depends slightly on which other texts are in the
same batch. Ingest embeds one document per call. The old `kb:reembed` used batches of 64 chunks across documents, so
the same text gave other vectors than a fresh ingest. On the baseline text that moved one Norwegian question (recall@5
0.78 → 0.67, MRR 0.72 → 0.71). `kb:reembed` now embeds one document per call, like ingest, and gave the baseline
exactly. One question in either direction is therefore within the noise of this setup.

**Variants** (measured, top 10, 32 covered questions: 23 English, 9 Norwegian). Recall@1 / recall@5 / MRR:

| Variant | All | English | Norwegian |
|---|---|---|---|
| Baseline (title, section and text on separate lines; text column without context) | 0.63 / 0.84 / 0.72 | 0.74 / 0.87 / 0.80 | 0.33 / 0.78 / 0.52 |
| Text only in the embedding (ablation) | 0.63 / 0.81 / 0.71 | 0.74 / 0.91 / 0.82 | 0.33 / 0.56 / 0.44 |
| Path in the embedding | 0.69 / 0.88 / 0.77 | 0.74 / 0.91 / 0.82 | 0.56 / 0.78 / 0.67 |
| Path in the embedding and the text column | 0.69 / 0.88 / 0.77 | 0.78 / 0.91 / 0.84 | 0.44 / 0.78 / 0.61 |
| Path in the text column only (embedding as baseline) | 0.66 / 0.84 / 0.73 | 0.78 / 0.87 / 0.82 | 0.33 / 0.78 / 0.50 |
| Path and neighbours (200) in the embedding | 0.72 / 0.94 / 0.80 | 0.74 / 0.96 / 0.83 | 0.67 / 0.89 / 0.74 |
| **Chosen:** path and neighbours (200) in the embedding, path in the text column | **0.75 / 0.91 / 0.81** | **0.78 / 0.96 / 0.85** | **0.67 / 0.78 / 0.70** |

Also measured: neighbours of 100 and 400 characters (without the path in the text column) gave 0.72 / 0.94 / 0.81 both,
only the end of the previous chunk 0.69 / 0.94 / 0.81, only the start of the next 0.72 / 0.91 / 0.80, and neighbours
across section boundaries 0.66 / 0.91 / 0.77. The chosen variant without neighbours to and from table chunks gave
0.72 / 0.88 / 0.78 (Norwegian 0.56 / 0.67 / 0.61), so tables keep their neighbours. All rows except the chosen one were run before the repeated-title rule
was added. The chosen variant gave the same numbers with and without it.

The same variants rebuilt with batches across documents (the other batching): baseline 0.63 / 0.84 / 0.71, path in the
embedding 0.69 / 0.88 / 0.77, path in both 0.66 / 0.88 / 0.76, path and neighbours 0.72 / 0.88 / 0.78, chosen 0.75 /
0.88 / 0.80. The chosen variant has the best recall@1 and MRR in both batchings.

**Chosen variant against the baseline, per question** (measured). Rank of the first relevant hit, "–" for none in the top 10:

| Question | Language | Baseline | Chosen |
|---|---|---|---|
| gs-warmup | Norwegian | 3 | 1 |
| pts-morton | Norwegian | 2 | 1 |
| pf-target-encoding | Norwegian | 3 | 1 |
| pf-knn | English | 2 | 1 |
| 2dgs-ray-splat | English | – | 2 |
| 2dgs-degenerate | English | – | 4 |
| nsm-limitations | Norwegian | – | 3 |
| gs-memory | Norwegian | 2 | – (paper at no. 2, top hit 2DGS "2.2 3D reconstruction") |

The other 24 questions have the same rank. `2dgs-mesh` and `nsm-features` are still misses with the paper at no. 1.

| Uncovered questions | Baseline | Chosen |
|---|---|---|
| Top vector similarity, max | 0.858 | 0.867 |
| Top vector similarity, covered median | 0.879 | 0.880 |

**What it shows:**

- The section path in the embedding is what helps most. In the baseline the title and section were already in the embedding text,
  but on separate lines without the hierarchy. One line with the path gave +2 questions at recall@1 and +1 at recall@5. Taking the
  context out of the embedding (text only) lost 2 Norwegian questions at recall@5, so the embedding context already did
  work for Norwegian questions. A guess, not measured: Norwegian questions rely mostly on the vector search, where the
  English headings help the multilingual model.
- Neighbours add on top: they help the misses where the answer starts or ends at a chunk boundary (`2dgs-ray-splat`,
  `2dgs-degenerate`, `nsm-limitations`). The size (100, 200, 400) made no measurable difference. 200 was chosen as the middle.
- The path in the text column of the keyword index is close to neutral. Against path and neighbours in the embedding
  only, it gives +1 question at recall@1 in both batchings, and −1 at recall@5 in one of them (Norwegian recall@5 0.89 →
  0.78). That is within the noise, so the measurements do not show that it helps or hurts. It was kept because the task asked
  for the path in the lexical index too. The title and section were already in their own FTS5 columns, so their words now
  count twice in BM25.
- About ten variants were tried on the same 32 questions, and there is no separate test set. The best variants differ by
  one question, so the choice between them is partly chance. The step from the baseline is larger than that.
- Total: recall@1 0.63 → 0.75 (+4 questions), recall@5 0.84 → 0.91 (+2), MRR 0.72 → 0.81. The gain is mostly Norwegian
  (recall@1 0.33 → 0.67), English recall@1 goes up one question (0.74 → 0.78). With 32 questions, and 9 Norwegian ones, these are
  small numbers. Treat it as a clear direction, not a precise size.
- The relevance threshold does not get easier: the highest uncovered similarity rose from 0.858 to 0.867.
- One regression: `gs-memory` (Norwegian, "how much memory …") fell out of the top 10 because 2DGS fills slots
  higher up. Not investigated further.

**Cost** (measured). `kb:reembed` of the 360 chunks took 11 s on this machine. The embedding texts are up to about 400
characters longer. Counted with the model's tokenizer, 20 of the 360 embedding texts are now over the 512-token limit
(13 tables and 7 text chunks, at most 1012 tokens), against 7 before. The model cuts the end, so for those chunks the next
neighbour and part of the chunk itself are not embedded. Leaving tables out of the neighbour context brought it down to 13
but scored lower (see above).

**On the server:** stop the server and run `npm run kb:reembed` (in Docker: `node dist/reindex.js`, see the README). The schema
does not change (`user_version` stays 3). The context version is stored as `chunk_context` in the `meta` table, and the
server warns at startup until the index has been rebuilt. For the eval index, `npm run eval:kb -- --reingest` builds it
from the PDFs again (needs Docling). `KB_DATA_DIR=data/eval-kb npm run kb:reembed` rebuilds it from the stored chunks,
but does not update `eval-setup.json`, so the eval still warns that the code changed.

The marker is one value for the whole knowledge base. If the server is rolled back to an image without chunk context
after the rebuild, documents ingested then get the old format without any warning later. After rolling forward again,
run `kb:reembed` once more.

## PDF parsing

See [pdf-parsing.md](pdf-parsing.md): a CC BY 4.0 paper with 12 formulas, 9 tables and 17 figures.

## The home server (11 November 2026)

Built and tested by a Claude Code session on the user's home server: Linux x86_64, Node 24.22.1 (nvm), npm 11.19.1,
Docker 29.9.3 and Compose 5.7.0. `CONTACT_EMAIL` and `OPENALEX_API_KEY` were set, `SEMANTIC_SCHOLAR_API_KEY` was not.

| Step | Result |
|---|---|
| `npm ci` | First failed with `not found: make`. npm 11 ran `node-gyp rebuild` for better-sqlite3 even though prebuilt binaries are included. OK after installing `build-essential`. Build tools are now a documented requirement. |
| typecheck, test, build | OK. 65/65 tests. |
| `docker compose up -d docling` | OK. The formula model downloaded in 17 s, and `/health` answered after about 10 s. |
| E2E | **All 10 steps OK.** |

What the E2E run showed in addition to the runs in the sandbox:

- **OpenAlex and Unpaywall** answered. Both reported the arXiv location that `ingest_document` fetched the full text from.
- **Semantic Scholar** answered without a key from the home server's IP address. `get_citations` fetched both "cited by"
  and references from there.
- **Docling with formula enrichment** took 106 s for the same paper that took 404–568 s in the sandbox (14 pages, 12/12
  formulas as LaTeX, 85 chunks).
- The citations in `search_knowledge` were the same as in the sandbox, now with the DOI.

E2E shows that the sources answer, not how well the search hits with OpenAlex. The evaluation (`npm run eval`) has not
been run on the home server yet.

## Production bug: bot check from PMC (12 November 2026)

On the home server, document 7 (Galey 2022, DOI 10.1177/15554120221106927) was fetched from
`https://pmc.ncbi.nlm.nih.gov/articles/PMC10170568/`. The only thing indexed was the bot check
("Checking your browser before accessing pmc.ncbi.nlm.nih.gov …"): 0 pages and 1 chunk, with status `indexed`.

Fixed and verified live from the cloud sandbox with the same URL:

- The link was recognized as PMC. The full text was fetched as JATS XML from the Europe PMC REST API
  (`www.ebi.ac.uk/europepmc/webservices/rest/PMC10170568/fullTextXML`), and the web page was not touched.
- The result was 66 chunks with sections, license `cc-by-nc` (open, from Europe PMC), DOI and title. It took 23 s,
  of which 10 s was the `Crawl-Delay` from robots.txt on www.ebi.ac.uk.
- `search_knowledge` found relevant excerpts with a citation to the DOI.
- Europe PMC's own web page (`europepmc.org/articles/…?pdf=render`) answered with the Cloudflare challenge "Just a moment…"
  (HTTP 403) from the sandbox. That route was therefore not used.

Document 7 on the home server must be indexed again (`ingest_document` with the PMC URL and `replace: true`).

## EPUB (12 November 2026)

Tested on the W3C/IDPF sample book "Accessible EPUB 3" (Matt Garrish, O'Reilly 2012), assembled from the extracted
sources in `IDPF/epub3-samples`. The book was not added to the repository.

- Parsing and indexing took 171 ms (with hash embeddings), and gave 229 chunks and 187,000 characters of text.
- Metadata: title, author, year 2012, ISBN 9781449328030, publisher and language were right. The license became `restricted` (a copyright line in `dc:rights`).
- Section paths such as "Talk to Me: Media Overlays › Building an Overlay", and citations with the chapter and ISBN.
- The book has no page list, so citations show the chapter.
- The first version of the watermark filter removed three lines from the publisher (contact addresses and a sales text).
  The rule was tightened to purchase wording and email lines that recur. After that no lines were removed from this book.
- The chapter name in the table of contents ("1. Introduction") and the heading in the file ("Chapter 1. Introduction")
  gave a double heading. That is fixed with a looser comparison.

Real EPUBs with DRM or a watermark from a store have not been tested. The DRM checks are tested with synthetic files
(rights.xml, sinf.xml, encrypted content, binary content and obfuscated fonts).

## Not verified

- Search quality with OpenAlex and Semantic Scholar available (`npm run eval` on the home server).
- Semantic Scholar recommendations (`includeRecommendations`) and influential citations in `get_paper` against real responses.
- Connecting from Claude Desktop/Claude Code as the client (the server is tested over stdio with the SDK client, which is the same protocol).
- Docling with a GPU, OCR of scanned PDFs, and ingesting HTML/DOCX via Docling.
- `EMBEDDING_PROVIDER=openai` (Ollama etc.) against a real endpoint.
- Performance with many documents in the knowledge base (tested with one document of 85 chunks).
- GROBID (not run; the choice of Docling is based on the Docling test and the GROBID documentation).
