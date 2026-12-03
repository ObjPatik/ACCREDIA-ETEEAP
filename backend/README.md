# ACCREDIA — Backend Service

Django REST API and AI evaluation pipeline for the **ACCREDIA** AI-Assisted ETEEAP Enrollment System (Cebu Institute of Technology – University).

---

## 🧰 Tech Stack & Engines

- **Python 3.11+ / 3.12** — core language
- **Django 5.2** (`Django==5.2.14`) — web framework
- **Django REST Framework** (`djangorestframework==3.17.1`) — RESTful API layer
- **PostgreSQL / SQLite** — database (PostgreSQL via Supabase in production, SQLite or Postgres in dev)
- **Google Gemini API** (`google-genai==2.4.0`, `google-generativeai==0.8.6`) — primary LLM provider (`gemini-flash-latest`, `gemini-3.6-flash`, `gemini-pro-latest`)
- **PyMuPDF (fitz)** (`PyMuPDF==1.26.3`) — digital PDF vector text & layout extraction
- **RapidOCR ONNX Runtime** (`rapidocr-onnxruntime==1.4.4`) — high-performance OCR for scanned transcripts
- **SimpleJWT** (`djangorestframework_simplejwt==5.5.1`) — token-based authentication with role enforcement
- **django-cors-headers** (`django-cors-headers==4.9.0`) — CORS configuration

---

## 📋 Prerequisites

- **Python 3.11+** installed (`python --version`)
- **virtualenv** or Python's built-in `venv`
- A **Gemini API Key** *(optional; if omitted, the system seamlessly falls back to its local heuristic rule engine)*

---

## 🚀 Local Setup & Run

### 1. Create and Activate Virtual Environment

**Windows (PowerShell):**
```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```
*(If PowerShell restricts script execution, run `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass` or activate with `.\.venv\Scripts\activate.bat` in CMD).*

**macOS / Linux:**
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
```

### 2. Install Dependencies

```bash
pip install --upgrade pip
pip install -r requirements.txt
```

### 3. Configure Environment Variables

Create `.env` in `backend/`:

```env
SECRET_KEY=django-insecure-your-secret-key
DEBUG=True
DATABASE_URL=sqlite:///db.sqlite3
# For Supabase/PostgreSQL connection:
# DATABASE_URL=postgresql://user:password@host:port/dbname
SUPABASE_URL=
SUPABASE_ANON_KEY=
GEMINI_API_KEY=your_gemini_api_key_here
```

### 4. Run Migrations & Setup Media

```bash
python manage.py migrate
```

Create media folders:
- Windows PowerShell: `New-Item -ItemType Directory -Force -Path media\docs`
- Linux / macOS: `mkdir -p media/docs`

### 5. Start Development Server

```bash
python manage.py runserver 127.0.0.1:8000
```

- API Base: `http://localhost:8000/api/`
- Health check: `http://localhost:8000/api/`
- Django Admin: `http://localhost:8000/admin/`

---

## 🔑 AI Fallback Pipeline

The backend includes a resilient 3-tier fallback architecture:
1. **Google Gemini API (Primary):** Analyzes course syllabi, matches industry skills to BSIT competencies, and powers AccrediaBot.
2. **Emergent Fallback:** Redundant provider support.
3. **Local Heuristic Rule Engine (Offline Fallback):** Regex-based code and title similarity with unit verification. Automatically skips external AI calls if local match confidence is $\ge 90\%$.

All external AI requests are bounded by a 45-second timeout safeguard (`AI_CALL_TIMEOUT`).

---

## Certificate Valuation (REQ-302)

Applicants can upload certificate documents. An evaluator or administrator reviews the source document and submits verified metadata through:

```http
POST /api/documents/{document_id}/value-certificate/
```

The request includes `certificate_title`, `issuer_name`, `issuer_tier`, `issue_date`, `contact_hours`, `assessment_rigor`, `verification_note`, and `confirm_verified: true`. Certificate metadata is entered and confirmed by the evaluator; the upload is not treated as verified OCR output.

The rubric is configured in `accredia/settings.py` as `CERTIFICATE_VALUATION_RUBRIC`. Its default weights are issuer 30%, contact hours 25%, assessment rigor 30%, and recency 15%. Contact-hour score is capped at 100 when hours reach the 54-hour benchmark. The issuer, assessment, and recency score bands are also defined there. Increment the rubric `version` whenever scoring policy changes.

Each valuation stores its total score, per-criterion scores and weighted points, verification details, rubric version, and a snapshot of the rubric used. Apply the schema with `python manage.py migrate`.

## Certificate-to-BSIT Semantic Matching (REQ-303)

After verifying certificate metadata and competency descriptors, an evaluator or administrator can request recommendations with:

```http
POST /api/documents/{document_id}/match-certificate/
```

The service embeds the verified competency descriptors and stored BSIT course code, title, and description with the configured Sentence-BERT model (`sentence-transformers/all-MiniLM-L6-v2` by default), then ranks cosine similarities. The stored course descriptions are the curriculum text available to the matcher; this endpoint does not fetch or compare full syllabi. Only the Top-3 matches at or above the portfolio-support threshold are returned. The default recommendation bands are Full Credit (similarity >= 0.80), Partial Credit (>= 0.60), and Portfolio Support (>= 0.40); candidates below 0.40 are omitted. These are configurable in `CERTIFICATE_SUBJECT_MATCHING`.

The endpoint excludes courses already approved or overridden for the application, reports those exclusions, and persists the recommendations, model name, and generation time. Similarity is a ranking signal, not a calibrated probability or an automatic accreditation decision. Actual credit remains subject to evaluator approval and the REQ-304 safeguards, including the 54 verified contact-hour minimum and one-course-per-certificate rule.

The backend dependency `sentence-transformers==5.1.1` includes the model inference stack. On first matching, the model must be available locally or downloadable by the backend environment; dependency or model loading failures are returned as an explicit service-unavailable response. The model and curriculum embeddings are cached for reuse. Confirm the selected production Python version has compatible PyTorch wheels before deployment.

The requested Top-3 hit rate (>=85%) and Cohen's kappa (>=0.75) are evaluation targets, not guaranteed by the implementation. They require a labeled CIT-U BSIT benchmark and independent evaluator judgments before being reported as achieved.

## Conflict-Safe Course Credits (REQ-304)

Evaluators may credit a verified certificate to one curriculum subject by selecting an uncredited course in the certificate valuation panel. Certificate credit requires at least 54 verified contact hours. The same application cannot actively credit one curriculum subject from multiple evidence sources, reuse one TOR subject for multiple curriculum subjects, or use one certificate valuation for multiple subjects. Approved and overridden credits count as active; rejected credits do not block later valid evidence.

The evaluator API checks these rules inside database transactions, and partial unique constraints provide a final concurrency-safe guard. The migration flags legacy duplicate active credits for evaluator review before adding those constraints; flagged rows are retained as pending rather than silently discarded.

---

## 🧪 Testing

```bash
python manage.py test
python tests/test_matching_verification.py
```

## 🔐 Role-Based Access

Protected API endpoints require a JWT. Public registration creates applicant accounts only; roles cannot be selected during registration.

| Role | Access |
|---|---|
| Applicant | Create and manage only their own draft application, work experience, and documents. Can view their own applications and evidence; submitted applications and their evidence are read-only. |
| Evaluator | View non-draft applications and evidence, run or reprocess evaluation, make accreditation decisions, and enter mock rubric ratings during review. Cannot modify or delete original applicant documents or applications. |
| Admin | View all applications and evidence, upload curriculum, and configure mock rubric weights. Cannot make evaluation decisions or modify applicant evidence through the document APIs. |

Applicants cannot view other applicants' records. Evaluators cannot view draft applications or their evidence. Application status and evaluator-only fields are changed through their dedicated workflow actions rather than general application updates.

The mock rubric has three criteria: transcript-to-curriculum equivalency, relevant work experience, and training or industry certificates. Admins can configure the weights per program, which must total 100%; evaluators can assign 0–4 ratings and leave a criterion unassessed. The displayed score normalizes across rated criteria and does not approve or reject applications. Rubric ratings and weights are explicitly a prototype, not official CIT-U/CHED scoring. Certificate processing and the Admin issuer whitelist are not implemented. User/role administration is also not currently available.

---

## 📖 Global Architecture

For comprehensive system architecture, database schema, and live deployment details, refer to the [Root README](../README.md).