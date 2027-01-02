# w2fu

Self-hosted US Federal and multi-state quarterly tax, reconciliation, and W-4 withholding workspace — kung-fu with W-2s.

`w2fu` ingests PDF tax documents from Nextcloud WebDAV or direct upload, extracts and reconciles line items locally in PostgreSQL, estimates Federal and state liability, models RSU vesting schedules, and calculates quarterly Safe Harbor payments and per-paycheck withholding adjustments.

## Implemented Features

- **Document Ingestion & Provenance:** Syncs PDFs from a Nextcloud WebDAV folder or accepts browser uploads, extracts page text and tables locally via `pdfjs-dist`, stores exact page/line provenance with optional local Ollama Tier 2 fallback (`LLM_FALLBACK_ENABLED=true`), and lets you inspect or override individual line items with an audit log.
- **Deterministic Tier 1 Parsers:** Built-in parsers for Form W-2, prior-year tax returns (Form 1040, CA Form 540, NY Form IT-203), Workday payslips, Cal Employee Connect payslips, Shareworks RSU quarterly statements and 1099-B summaries, Fidelity Consolidated 1099 & NetBenefits 401(k), Wealthfront Consolidated 1099, Chase 1099-INT, and Apple Savings / Card statements.
- **Reconciliation & Deduplication:** Automatically ranks authoritative sources so income and withholding are not double-counted (W-2 supersedes YTD payslips, latest YTD supersedes earlier YTD/monthly payslips, 1099s supersede monthly bank/brokerage statements, and RSU vest income reconciles against YTD payslips and W-2s).
- **Auto-Detected & Configurable Multi-State Support:** Automatically detects active states from W-2 Box 15–17, payslips, prior-year returns, and RSU allocations, with full manual overrides in Settings.
- **Quarterly & Paycheck Planning:** Side-by-side Safe Harbor (100% / 110% prior year, 90% current year, CA $1M+ AGI rule) vs. Projected Actual quarterly tracking, optional Schedule AI (IRS 2210 / FTB 5805) annualization, direct payment ledger, and W-4 Step 4(c) / state per-paycheck gap modeling.
- **RSU Schedule Modeling:** Tracks grant allocations across states and workdays, vested vs. projected releases, price-sensitivity overrides, and supplemental withholding modeling.
- **Nextcloud Auto-Filing:** Organizes reviewed PDFs into `<root>/<year>/<owner>/<category>/` folders via WebDAV `MOVE` with dry-run preview, filename collision handling, and one-click undo.

## Quick Start (Docker Compose + GHCR)

1. Clone the repository and create a `.env` file from `.env.example`:

   ```bash
   git clone https://github.com/sahilanguralla/w2fu.git
   cd w2fu
   cp .env.example .env
   chmod 600 .env
   ```

2. Edit `.env` and replace all `CHANGE_ME_*` placeholders (`DATABASE_PASSWORD`, `POSTGRES_SUPERUSER_PASSWORD`, `APP_ADMIN_PASSWORD`, `NEXTCLOUD_URL`, `NEXTCLOUD_USERNAME`, `NEXTCLOUD_APP_PASSWORD`, `APP_ORIGIN`).

   For local plain-HTTP testing on `http://localhost:8080`, set:

   ```dotenv
   APP_ORIGIN=http://localhost:8080
   SECURE_COOKIES=false
   ```

   Keep `SECURE_COOKIES=true` and an `https://` `APP_ORIGIN` when running behind a TLS reverse proxy.

3. Start the stack:

   ```bash
   docker compose up -d
   ```

   On every start and upgrade, the one-shot `w2fu-migrate` service runs `node apps/api/dist/db-migrate.js` as the Postgres superuser to idempotently create/verify the least-privilege `w2fu_app` role, apply all SQL migrations bundled in the image (`apps/api/migrations/`), and enforce DML-only grants before the `w2fu` application container starts. In this default Compose layout, the `w2fu` runtime container never receives `POSTGRES_SUPERUSER` credentials.

   **Optional single-container startup migrations:** If you deploy or update only the `w2fu` container without running `w2fu-migrate`, pass `POSTGRES_SUPERUSER_PASSWORD` (and `POSTGRES_SUPERUSER` if not `postgres`) into the `w2fu` container environment while keeping `AUTO_MIGRATE_ON_STARTUP=true` (the default). On startup, `w2fu` automatically applies pending SQL migrations under a PostgreSQL advisory lock, closes the superuser connection, and opens the runtime pool using only the least-privilege `DATABASE_USER` role (`DATABASE_USER` must still differ from `POSTGRES_SUPERUSER`). Note the security trade-off: giving `POSTGRES_SUPERUSER_PASSWORD` to the long-running `w2fu` container exposes the superuser password to that container's environment, whereas running the separate one-shot `w2fu-migrate` service isolates superuser credentials completely from the web server. Set `AUTO_MIGRATE_ON_STARTUP=false` to force startup migrations off; whenever startup migrations are skipped, `w2fu` runs a lightweight read-only schema check and fails fast with actionable instructions if required tables are missing. (Standalone DBA scripts remain available in `deploy/postgres-init.sh` and `deploy/apply-migrations.sh` for external PostgreSQL setups.)

4. Open `http://127.0.0.1:8080` (or your configured HTTPS reverse-proxy origin) and sign in with `APP_ADMIN_USERNAME` and `APP_ADMIN_PASSWORD`.

Multi-architecture images (`linux/amd64` and `linux/arm64`) are published to `ghcr.io/sahilanguralla/w2fu`: `:latest`, `:X.Y.Z`, and `:X.Y` track official releases, while `:main` tracks the `main` branch.

## Deploying with Komodo (UI Stack) & Forgejo

`docker-compose.yml` is self-contained (zero relative host bind mounts, no top-level `name:` or `container_name:` overrides) so you can deploy it directly in a **Komodo UI Stack** and pull images from **GHCR** or a self-hosted **Forgejo Container Registry**.

### 1. Komodo UI Stack Setup

1. Create a new **Stack** in Komodo and paste the contents of `docker-compose.yml` into the **File Contents** editor.
2. In the Stack **Environment** panel, paste `.env.example` and replace every `CHANGE_ME_*` placeholder:
   - **Image override:** Set `W2FU_IMAGE` to pin a release tag or point at your Forgejo registry (for example, `W2FU_IMAGE=git.example.com/owner/w2fu:0.1.0` or a `@sha256:...` digest). Both `w2fu` and `w2fu-migrate` use `W2FU_IMAGE` so migrations always match the deployed app version. Optionally override `POSTGRES_IMAGE` if mirroring Postgres locally.
   - **Reverse proxy binding:** `W2FU_BIND_ADDRESS` defaults to `127.0.0.1` and `W2FU_PORT` defaults to `8080`. If Komodo runs behind a reverse proxy on another host or interface, set `W2FU_BIND_ADDRESS=0.0.0.0` (or a specific LAN/Tailscale IP), set `APP_ORIGIN=https://w2fu.yourdomain.com`, and keep `SECURE_COOKIES=true`.
   - **Database credentials:** Set distinct `POSTGRES_SUPERUSER_PASSWORD` and `DATABASE_PASSWORD` values, and keep `DATABASE_USER=w2fu_app` (never equal to `POSTGRES_SUPERUSER`).
3. Deploy the stack. Komodo runs `postgres` → `w2fu-migrate` (exits `0` after bootstrapping `w2fu_app`, applying migrations, and enforcing DML-only grants) → `w2fu`.
4. **Upgrading:** Bump `W2FU_IMAGE` to the new tag in Komodo and redeploy. With the default stack, `w2fu-migrate` automatically runs any new migrations on the existing `w2fu-postgres-data` volume before starting the new `w2fu` container. If your Komodo stack updates only the `w2fu` service without `w2fu-migrate`, add `POSTGRES_SUPERUSER_PASSWORD` to the `w2fu` service environment (with `AUTO_MIGRATE_ON_STARTUP=true`, the default) so new SQL migrations are applied automatically on container startup.

### 2. Building & Publishing with Forgejo Container Registry

When mirroring or hosting `w2fu` on Forgejo with Forgejo Actions enabled, `.forgejo/workflows/docker-publish.yml` runs `lint`, `test`, and publishes container images directly to your Forgejo instance's Container Registry (`<forgejo-host>/<owner>/<repo>`):

- **Default zero-config behavior:** Derives the registry host from `github.server_url`, tags `:main` on `main` pushes, tags `:X.Y.Z`, `:X.Y`, and `:latest` on stable `v*` release tags (omitting `:latest` for pre-releases), tags `:sha-<short>`, and stamps `org.opencontainers.image.source` so the package links back to your Forgejo repository.
- **Optional Forgejo repository variables (`Settings → Actions → Variables`):**
  - `FORGEJO_REGISTRY` — Override registry hostname if it differs from your Forgejo web URL.
  - `FORGEJO_REGISTRY_USERNAME` — Override the registry login username (defaults to `github.actor`).
  - `DOCKER_PLATFORMS` — Override target architectures (defaults to `linux/amd64,linux/arm64`; set to `linux/amd64` on single-arch runners without QEMU).
- **Optional Forgejo repository secret (`Settings → Actions → Secrets`):**
  - `FORGEJO_REGISTRY_TOKEN` — Forgejo Personal Access Token with `write:package` scope if your instance requires a PAT instead of the built-in workflow token.
- **Private Forgejo registry in Komodo:** Add your Forgejo host and a read-only (`read:package`) token under Komodo **Settings → Providers → Docker Registry Accounts**, select that account on your Stack (or configure registry credentials on the Periphery host), and set `W2FU_IMAGE=<forgejo-host>/<owner>/w2fu:<tag>`.

## State Auto-Detection & Configuration

By default (`mode: "auto"`), `w2fu` does not assume any state residency until documents or settings specify one:

- **Auto-detection:** Parsing a W-2 (Box 15–17), state payslip, Workday `Work - XX` tax line, prior-year state return, or non-zero RSU state allocation registers that state as active. Unused states stay hidden from Dashboard cards, quarterly tables, and the Withholding Planner.
- **Built-in engines:** Full progressive brackets, standard deductions, credits, and rules for Federal, California (Form 540, Schedule S Other State Tax Credit, Mental Health Services Tax, CASDI), and New York (Form IT-203 nonresident allocation and tax-benefit recapture).
- **No-income-tax states:** `AK`, `FL`, `NV`, `NH`, `SD`, `TN`, `TX`, `WA`, and `WY` automatically calculate `$0.00` state income tax.
- **Flat-rate & custom-bracket states:** Any other US state or DC can use its built-in flat-rate baseline or be customized in **Settings -> Household & States** with a custom flat rate, standard deduction, or multi-tier progressive brackets, plus resident vs. non-resident state overrides and owner display names/PDF matching keywords.

## Security & Privacy Model

- **Local-only processing:** Tax PDFs are fetched from your own Nextcloud instance or uploaded directly. Optional Tier 2 fallback points only at your configured local Ollama endpoint (`LLM_FALLBACK_ENABLED=false` by default).
- **Strict Content Security Policy:** Served with `default-src 'self'`, `script-src 'self'`, `style-src 'self'`, `frame-ancestors 'none'`, zero external CDNs, and zero inline styles or scripts.
- **PII masking by default:** SSNs, EINs, and account numbers in extracted raw text and table previews are masked before reaching the API/UI unless explicitly revealed per session.
- **Hardened runtime & auth:** Argon2id password hashing, `__Host-w2fu_session` HttpOnly/SameSite cookies, CSRF double-submit tokens, `Origin`/`Referer` enforcement, login/API rate limiting, non-root read-only container filesystem, and DML-only PostgreSQL privileges (`w2fu_app` cannot run DDL).

## Development & Testing

`w2fu` runs on Node.js 24+ with an Express.js + PostgreSQL strict TypeScript backend (`src/`) and a React 19 + TypeScript UI bundled via `esbuild` (`frontend/src/` -> `static/ui.js`). Browser UI checks use Playwright's Chromium, downloaded by `npm install`. On a minimal Linux image, install the browser's system libraries with `npx playwright install --with-deps chromium`.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Additional repository checks, formatting, and local startup:

```bash
npm run check:repo    # safety, secret-pattern, conflict-marker, and syntax checks
npm run format:check  # check formatting with Prettier
npm run format        # format TS/TSX/JS/JSON/YAML/MD files with Prettier
npm run watch         # rebuild frontend UI bundle on change
npm start             # run compiled Express server (dist/src/webapp.js)
npm run commit        # interactive Commitizen prompt
```

Git hooks (`npm ci` / `npm install` activates Husky `pre-commit` checks—auto-formatting staged files with Prettier, running `scripts/repo-checks.ts --staged`, `npm run typecheck`, `npm run build`, and `npm test`—and `commit-msg` Conventional Commit linting).

## Releases

`w2fu` uses [Release Please](https://github.com/googleapis/release-please) with [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `feat!:`, or a `Release-As: X.Y.Z` commit footer for explicit version jumps such as `1.0.0`), enforced locally via Husky + commitlint and on pull requests via GitHub Actions:

1. Commits pushed to `main` keep an open **Release PR** up to date with `CHANGELOG.md` and `package.json` (routine pushes publish `:main` and `:sha-<short>` only, leaving `:latest` on the last release).
2. Merging the Release PR runs the full test suite, tags `vX.Y.Z`, publishes the GitHub Release, and builds and pushes multi-arch `ghcr.io/sahilanguralla/w2fu` images tagged `:X.Y.Z`, `:X.Y`, `:latest`, `:main`, and `:sha-<short>` in a single workflow run.
3. Manual `v*` tag pushes remain supported as an escape hatch (pre-release tags such as `v0.2.0-rc.1` omit `:latest`).

> **One-time repository setting:** Enable **Allow GitHub Actions to create and approve pull requests** in GitHub under **Settings → Actions → General → Workflow permissions** so Release Please can open Release PRs with `GITHUB_TOKEN`.

## Disclaimer

This software provides tax estimation and record-keeping tools for informational purposes only. It is **not tax advice**, accounting advice, or legal advice. Verify all figures and consult a qualified tax professional before filing returns or making estimated tax payments.
