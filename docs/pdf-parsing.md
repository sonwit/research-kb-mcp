# PDF parsing: test on an openly licensed paper

**Paper:** Kerbl, Kopanas, Leimkühler and Drettakis, *3D Gaussian Splatting for Real-Time Radiance Field Rendering*,
arXiv:2308.04079v1 (published in ACM Transactions on Graphics 42(4), 2023, DOI 10.1145/3592433).
**License:** CC BY 4.0 (from arXiv OAI-PMH: `http://creativecommons.org/licenses/by/4.0/`).
14 pages, 12 numbered formulas, 9 tables and 17 figures. The short quotes below are reproduced under CC BY 4.0.

**Setup:** docling-serve 1.38.2 (docling 2.142.1) in Docker, CPU only, started with `docker compose up -d docling`.
Options: `do_ocr=false`, `do_table_structure=true` (TableFormer, accurate), `do_pdf_heading_hierarchy=true`,
`image_export_mode=placeholder`. The result was run through the server's own parser (`src/parsers/docling.ts`) and
chunker (`src/kb/chunker.ts`, 1200 characters, 150 overlap). The test date is 2 November 2026.

Repeat the test:

```bash
docker compose up -d docling
```

```bash
npm run pdf-report -- --arxiv 2308.04079 --mode both
```

## Result

| | Without formula enrichment | With formula enrichment (default) |
|---|---|---|
| Time (Docling, CPU, several runs) | 58–98 s | 404–568 s |
| Blocks / chunks | 298 / 83 | 298 / 85 |
| Formulas found | 12 | 12 |
| Formulas as LaTeX | 0 | 12 |
| Tables | 9 | 9 |
| Figures (captions) | 17 (17) | 17 (17) |
| Headings | 25 (levels 1–3) | 25 |
| Blocks skipped (running headers/footers, repeated title) | 26 | 26 |
| Chunks without page numbers | 0 | 0 |

The times vary between runs (the first run loads the models). The block and chunk counts are from the current code,
after the filter for running page headers was added.

### Formulas

**Without formula enrichment** Docling has the formula region, but only the PDF's text layer, with mathematical Unicode
characters and lost structure. The server normalizes it with NFKC so the text becomes searchable, and marks it clearly:

```
[formula, not decoded: C = N∑ i=1 Ti αi ci , (2)]
[formula, not decoded: G(x) = e - 1 2 (x )T Σ-1 (x ) (4)]
```

Superscripts and subscripts, fractions and summation limits are lost. That is enough for keyword search, but not for
reading the formula.

**With formula enrichment** (the model `ibm-granite/granite-docling-258M`, downloaded by `docling-models` in Compose) all
12 formulas became LaTeX:

```latex
C = \sum _ { i = 1 } ^ { N } T _ { i } \alpha _ { i } { \mathbf c } _ { i } , \quad \ \ ( 2 )
\begin{array} { r } { G ( x ) \, = e ^ { - \frac { 1 } { 2 } ( x ) ^ { T } \Sigma ^ { - 1 } ( x ) } \quad ( 4 ) } \end{array}
\Sigma ^ { \prime } = J W \, \Sigma \, W ^ { T } J ^ { T } \quad ( 5 )
```

Spot checks against the PDF show the right structure. Weaknesses: text inside formulas sometimes comes out letter by
letter (`w i t h` for "with" in formula 1), spaces are scattered as tokens, and some formulas are wrapped in unnecessary
`array` environments. Formula numbers are kept. It costs about 4–7 times more time on CPU. If formula enrichment fails
(e.g. because the model is missing), the server parses the document again without it and adds a warning to the response.

### Tables

All 9 tables were found with rows, columns and caption, and are stored as separate chunks in Markdown, e.g.:

```
Table: Table 1. Quantitative evaluation of our method compared to previous work, computed over three datasets. …
| Dataset | Mip-NeRF360 | Mip-NeRF360 | Mip-NeRF360 | …
```

Merged header cells are repeated in every column they span (as above). Numbers and rows in the results tables match
in the spot checks. Large tables can give chunks above the target size (at most 2× the target size before they are split).

### Figures

17 figures were found. **Only the captions are indexed** ("Figure: …"), not the contents of the figures. Images are not
stored (`image_export_mode=placeholder`). Docling can describe images with a vision language model
(`do_picture_description`), but that is not turned on: it is slow on CPU and gives generated text that is not in the source.

### Structure and page numbers

- Every chunk has page numbers (from Docling's `prov.page_no`), and the section path is built from the heading levels, e.g.
  `5 OPTIMIZATIONWITH ADAPTIVE DENSITY CONTROL OF 3D GAUSSIANS › 5.2 Adaptive Control of Gaussians`.
- Running headers and footers (`page_header`/`page_footer`) are skipped.
- A running page header with the title and page number was wrongly marked as a level 6 heading. It is now filtered out
  (`isRunningTitle`), so the section path for section 7 is not polluted.
- The reference list and acknowledgements (63 blocks) are not indexed.
- Words can be run together where the PDF lacks spaces (`OPTIMIZATIONWITH`, `RELATEDWORK`). That affects headings,
  not the body text in the spot checks.
- Five chunks before the first section heading (authors, abstract) have no section, only page numbers.
- "Algorithm 1" was marked as a heading and the code in the algorithm as `code`.

## Assessment

Docling is good enough for the knowledge base: text, page numbers, sections and tables are reliable, and with formula
enrichment the formulas become usable LaTeX. The main cost is time on CPU. With a GPU (CUDA image) it is expected to be
considerably faster, but that has not been tested here.

GROBID was not run. Based on its documentation, GROBID gives formulas as text with coordinates, not LaTeX, and is weaker
on tables, but better on reference lists and bibliographic metadata. Since references are fetched from Semantic
Scholar/OpenAlex with `get_citations`, there was no reason to switch. A direct comparison on the same paper is a natural
next step if extracting references from PDFs becomes important.
