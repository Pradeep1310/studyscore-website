/* =====================================================================
   StudyScore App v3 - Sequence 2 (Survey Ingestion + Fallback Tracks)
   and Sequence 3 (directory) on the ivory design system.

   ------------------------- CONFIG (READ ME) --------------------------
   SUPABASE SETUP
   1. Create a free project at supabase.com, then paste your Project URL
      and anon public key into the two placeholders below.
   2. The anon key is designed to be public in client code. Real security
      comes from Row Level Security on the server, NOT from this file:
      anything enforced only in browser JavaScript can be bypassed, so
      the duplicate-document block and review moderation are enforced by
      the database (unique constraint + status column), and this client
      simply surfaces them.
   3. Run this SQL in the Supabase SQL editor (tables, B-Tree indexes,
      and RLS policies):

      create table agents (
        id uuid primary key default gen_random_uuid(),
        name text not null,
        slug text unique not null,
        city text, city_slug text, state text,
        destinations text[] default '{}',
        services text[] default '{}',
        summary text,
        master_agency_id uuid references agents(id),  -- DAG edge: branch -> processing aggregator
        created_at timestamptz default now()
      );
      create index agents_slug_idx on agents (city_slug, slug);

      create table surveys (
        id uuid primary key default gen_random_uuid(),
        agent_id uuid references agents(id),
        unlisted_agent_name text,
        destination text, city text, university text,
        fee_transparency smallint check (fee_transparency between 1 and 5),
        communication smallint check (communication between 1 and 5),
        visa_support smallint check (visa_support between 1 and 5),
        post_visa_support smallint check (post_visa_support between 1 and 5),
        overall_satisfaction smallint check (overall_satisfaction between 1 and 5),
        comment text,
        student_name varchar(255),   -- compliance only; column-level grant blocks public reads
        student_email varchar(320),  -- compliance only; column-level grant blocks public reads
        document_crypto_hash text,
        doc_path text,
        status text not null default 'pending',      -- pending -> verified / rejected (moderated)
        created_at timestamptz default now()
      );
      create unique index surveys_dochash_uniq on surveys (document_crypto_hash)
        where document_crypto_hash is not null;      -- duplicate docs raise error 23505
      create index surveys_agent_status_idx on surveys (agent_id, status);

      alter table agents enable row level security;
      alter table surveys enable row level security;
      create policy "public read agents" on agents for select using (true);
      create policy "public insert pending surveys" on surveys
        for insert with check (status = 'pending');
      create policy "public read verified surveys" on surveys
        for select using (status = 'verified');

      -- Storage: create a PRIVATE bucket named 'verification-vault' and add
      -- a policy allowing anon INSERT only. Never make it public.
      -- (see vault_setup.sql; also adds surveys.secure_proof_url)

   4. Until the placeholders are configured, the site falls back to the
      built-in seed directory below and the survey form shows an offline
      notice. Nothing on the live site breaks.

   SMOKE-TEST DATA POLICY (important)
   -  SEED_AGENTS lists real agencies with factual-only fields (name,
      city, typical destinations) and NO ratings. City and destination
      fields for the seven national brands come from general knowledge:
      verify each one against the agency's own website before launch.
   -  DEMO_SURVEYS contains SYNTHETIC review rows for smoke-testing the
      decay + Bayesian engine. They mount ONLY when DEMO_MODE is true
      AND the database returns zero verified surveys. Every score they
      produce is labelled "simulated" in the UI and a banner is shown.
      Publishing invented ratings for real agencies as if they were
      student reviews would be fabricated data and a legal risk, so
      DEMO_MODE ships as false. Flip it to true locally to smoke-test.

   SCORING MODEL (verified rows only in production)
     SurveyScore (locked weights, N/A reweighted) = 0.25*visa + 0.25*offer + 0.20*fee + 0.15*counselling + 0.15*post-admit  (1-5)
     Decay W(t) = exp(-LAMBDA * ageDays), LAMBDA = ln(2)/180 (50% per 180 days)
     R = sum(W*score)/sum(W) per agent; C_global = pooled decayed mean
     FinalScore = ( v/(v+m) )*R + ( m/(v+m) )*C_global, m = 10
     Display rule: score renders only when v >= DISPLAY_FLOOR reviews.
===================================================================== */
var SUPABASE_URL      = "https://bcydrffohjpbnmdujkig.supabase.co";  /* project ref from the anon key's "ref" claim - verify in Supabase dashboard > Settings > API */
var SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJjeWRyZmZvaGpwYm5tZHVqa2lnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODMzNTg5OTcsImV4cCI6MjA5ODkzNDk5N30.8yT-39gIJgjJszkSpgeIBKFJa4PjPHf8tpGAibXFqrI";

var sb = null;
try {
  if (/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(SUPABASE_URL) && SUPABASE_ANON_KEY.length > 20 && window.supabase) {
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  }
} catch (e) { sb = null; }

/* Localhost Sandbox Mode: when served from localhost / 127.0.0.1, every
   form submission is stored in this browser's localStorage instead of the
   live database, keeping production tables clean during testing. Inspect
   captured test rows via DevTools > Application > Local Storage
   (keys prefixed 'studyscore_sandbox_'). */
var SANDBOX = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
function sandboxInsert(table, row) {
  try {
    var key = "studyscore_sandbox_" + table;
    var arr = JSON.parse(localStorage.getItem(key) || "[]");
    row._sandbox_saved_at = new Date().toISOString();
    arr.push(row);
    localStorage.setItem(key, JSON.stringify(arr));
    return Promise.resolve({ error: null, sandbox: true });
  } catch (e) {
    return Promise.resolve({ error: { message: "Sandbox storage failed: " + (e && e.message ? e.message : e) } });
  }
}

var CONTACT_EMAIL = "pradeep@studyscore.in";
var CRM_BASE_URL  = "";     /* absolute origin of your CRM for the profile lead form */
var DOC_BUCKET    = "verification-vault";   /* PRIVATE storage bucket for document proofs */
var PLAYBOOK_URL  = "/studyscore-playbook-2026.pdf";   /* lead-magnet PDF: commit this file
                               next to index.html in the GitHub Pages repo */

var DEMO_MODE     = false; /* LIVE MODE: real database records only. Flip to true
                               locally to smoke-test with synthetic rows. */

var LAMBDA        = Math.LN2 / 180;
var M_FLOOR       = 10;
var DISPLAY_FLOOR = 10; /* Early score threshold (locked decision); full score at 25+ */
var CACHE_TTL     = 60000;

/* --------------------------------------------------------------------
   SEED DIRECTORY (fallback track). Factual-only fields, no ratings.
   The first three were checked against their own public websites
   earlier; the seven national brands below carry best-effort city and
   destination data from general knowledge. VERIFY EACH before launch.
-------------------------------------------------------------------- */
/* Seed ids are valid placeholder UUID strings so any code path that
   expects uuid-shaped ids (including DEMO_MODE scoring) never breaks.
   They do NOT exist in the database - see SEED_AGENT_IDS handling in
   submitSurvey(). */
var SEED_AGENTS = [
  { id: "00000000-0000-4000-8000-000000000001", name: "CHD Consultants", slug: "chd-consultants",
    city: "Bathinda", city_slug: "bathinda", state: "Punjab",
    destinations: ["Canada", "Australia", "UK", "USA"],
    services: ["Study visa counselling", "IELTS / PTE coaching"],
    summary: "Study abroad consultancy operating from Bathinda, Punjab, offering counselling for major English-speaking destinations along with IELTS and PTE coaching.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000002", name: "Visa Point Consultants", slug: "visa-point-consultants",
    city: "Bathinda", city_slug: "bathinda", state: "Punjab",
    destinations: ["UK", "Canada", "Australia", "New Zealand", "Europe", "Singapore"],
    services: ["Immigration and study visa services", "IELTS coaching"],
    summary: "Immigration and IELTS consultancy based in Bathinda, Punjab, serving students across multiple destination countries.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000003", name: "Career Creators Edu", slug: "career-creators-edu",
    city: "Mohali", city_slug: "mohali", state: "Punjab",
    destinations: ["Canada", "Australia", "UK", "Europe", "New Zealand"],
    services: ["Overseas education counselling", "IELTS coaching"],
    summary: "Overseas education consultancy headquartered in Mohali, Punjab, with counselling services across popular study destinations.",
    master_agency_id: null },
  /* ---- National brands: verify city/destinations before launch ---- */
  { id: "00000000-0000-4000-8000-000000000004", name: "IDP Education (India)", slug: "idp-education",
    city: "New Delhi", city_slug: "new-delhi", state: "Delhi",
    destinations: ["Australia", "UK", "Canada", "USA", "New Zealand", "Ireland"],
    services: ["Overseas education counselling", "IELTS testing partner"],
    summary: "International education services organisation with counselling offices across Indian cities. Provisional profile from public information.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000005", name: "Leap Scholar", slug: "leap-scholar",
    city: "Bengaluru", city_slug: "bengaluru", state: "Karnataka",
    destinations: ["UK", "USA", "Canada", "Australia", "Ireland"],
    services: ["Study abroad counselling", "Test prep", "Education financing"],
    summary: "Study abroad platform headquartered in Bengaluru offering counselling, test preparation, and financing products. Provisional profile from public information.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000006", name: "TC Global", slug: "tc-global",
    city: "New Delhi", city_slug: "new-delhi", state: "Delhi",
    destinations: ["UK", "Australia", "Canada", "USA", "Europe"],
    services: ["Global education counselling"],
    summary: "Global education and mobility organisation with centres across India. Provisional profile from public information.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000007", name: "Canam Consultants", slug: "canam-consultants",
    city: "Chandigarh", city_slug: "chandigarh", state: "Chandigarh",
    destinations: ["Canada", "UK", "Australia", "USA", "New Zealand"],
    services: ["Study visa counselling", "Coaching"],
    summary: "Study abroad consultancy with a large branch network across North India. Provisional profile from public information.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000008", name: "Edwise International", slug: "edwise-international",
    city: "Mumbai", city_slug: "mumbai", state: "Maharashtra",
    destinations: ["UK", "USA", "Canada", "Australia", "New Zealand", "Singapore"],
    services: ["Overseas education consultancy"],
    summary: "Overseas education consultancy headquartered in Mumbai with branches across India. Provisional profile from public information.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000009", name: "Y-Axis Overseas Careers", slug: "y-axis-overseas",
    city: "Hyderabad", city_slug: "hyderabad", state: "Telangana",
    destinations: ["Canada", "Australia", "UK", "Germany", "USA"],
    services: ["Overseas careers and study visa services"],
    summary: "Immigration and overseas careers company headquartered in Hyderabad. Provisional profile from public information.",
    master_agency_id: null },
  { id: "00000000-0000-4000-8000-000000000010", name: "Pyramid eServices", slug: "pyramid-eservices",
    city: "Jalandhar", city_slug: "jalandhar", state: "Punjab",
    destinations: ["Canada", "Australia", "UK", "USA", "New Zealand"],
    services: ["Study visa counselling", "IELTS coaching"],
    summary: "Study abroad and IELTS company based in Jalandhar with branches across Punjab. Provisional profile from public information.",
    master_agency_id: null }
];

/* --------------------------------------------------------------------
   DEMO_SURVEYS: synthetic smoke-test rows. NOT real student reviews.
   Mounted only when DEMO_MODE === true and the live query returns zero
   rows. Ages vary to exercise the 180-day half-life; counts vary so
   some agents cross DISPLAY_FLOOR (ranked) and others show
   "collecting", which is exactly what a smoke test must cover.
-------------------------------------------------------------------- */
var DEMO_SURVEYS = [
  { slug: "leap-scholar", daysAgo: 12,  fee: 4, counselling: 5, offer: 4, visa: 4, post: 3, destination: "UK",        university: "University of Leeds" },
  { slug: "leap-scholar", daysAgo: 60,  fee: 3, counselling: 4, offer: 4, visa: 4, post: 2, destination: "Canada",    university: "University of Toronto" },
  { slug: "leap-scholar", daysAgo: 210, fee: 5, counselling: 4, offer: 5, visa: 5, post: 4, destination: "Australia", university: "Deakin University" },
  { slug: "canam-consultants", daysAgo: 25,  fee: 2, counselling: 3, offer: 4, visa: 4, post: 2, destination: "Canada",    university: "Conestoga College" },
  { slug: "canam-consultants", daysAgo: 95,  fee: 3, counselling: 3, offer: 3, visa: 3, post: 3, destination: "Canada",    university: "University of Windsor" },
  { slug: "canam-consultants", daysAgo: 400, fee: 4, counselling: 4, offer: 4, visa: 4, post: 3, destination: "UK",        university: "Coventry University" },
  { slug: "idp-education", daysAgo: 40,  fee: 4, counselling: 4, offer: 4, visa: 4, post: 4, destination: "Australia", university: "Monash University" },
  { slug: "idp-education", daysAgo: 150, fee: 4, counselling: 3, offer: 4, visa: 4, post: 3, destination: "UK",        university: "University of Birmingham" },
  { slug: "edwise-international", daysAgo: 75,  fee: 3, counselling: 4, offer: 3, visa: 3, post: 2, destination: "USA",       university: "Arizona State University" },
  { slug: "pyramid-eservices",    daysAgo: 30,  fee: 4, counselling: 4, offer: 5, visa: 5, post: 3, destination: "Canada",    university: "University of Manitoba" }
];

/* Fast lookup: which dropdown ids are local seed/demo placeholders. */
var SEED_AGENT_IDS = {};
SEED_AGENTS.forEach(function (a) { SEED_AGENT_IDS[a.id] = true; });

var DEFAULT_TITLE = document.title;
var profileDestFilter = "";   /* active destination chip filter on a profile */
var cache = { agents: null, surveys: null, ts: 0, demo: false, offline: false };

/* ------------------------------ Utils ------------------------------ */
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function profilePathOf(a) { return "/agents/" + a.city_slug + "/" + a.slug; }
function profileUrl(a)    { return "https://studyscore.in" + profilePathOf(a); }
function showModal(title, msg) {
  document.getElementById("modalTitle").textContent = title;
  document.getElementById("modalMsg").textContent = msg;
  openModalEl("modalOv");
}
function closeModal() { closeModalEl("modalOv"); }


/* ------------------- Demo mount (synthetic rows) ------------------- */
function mountDemoSurveys(agents) {
  var bySlug = {};
  agents.forEach(function (a) { bySlug[a.slug] = a.id; });
  return DEMO_SURVEYS.map(function (d) {
    return {
      agent_id: bySlug[d.slug] || null,
      destination: d.destination,
      university: d.university,
      fee_transparency: d.fee,
      counselling_quality: d.counselling,
      offer_quality: d.offer,
      visa_support: d.visa,
      post_admit_support: d.post,
      post_visa_support: d.post,
      created_at: new Date(Date.now() - d.daysAgo * 86400000).toISOString()
    };
  }).filter(function (r) { return r.agent_id; });
}

/* ------------------------- Data layer (async) ------------------------- */
function loadData(force) {
  var now = Date.now();
  if (!force && cache.agents && (now - cache.ts) < CACHE_TTL) {
    return Promise.resolve(cache);
  }
  var finish = function (agents, surveys, offline) {
    var demo = false;
    if (DEMO_MODE && (!surveys || surveys.length === 0)) {
      surveys = mountDemoSurveys(agents);
      demo = true;
    }
    cache = { agents: agents, surveys: surveys || [], ts: Date.now(), demo: demo, offline: offline };
    return cache;
  };
  if (!sb) {
    return Promise.resolve(finish(SEED_AGENTS.slice(), [], true));
  }
  var agentsQ = sb.from("agents").select("*").order("name", { ascending: true });
  var surveysQ = sb.from("surveys")
    .select("agent_id, destination, fee_transparency, counselling_quality, offer_quality, visa_support, post_admit_support, post_visa_support, recommend_sibling, created_at")
    .eq("status", "verified")
    .then(function (r) {
      if (r.error) { /* migration not run yet: legacy columns only */
        return sb.from("surveys")
          .select("agent_id, destination, fee_transparency, communication, visa_support, post_visa_support, overall_satisfaction, created_at")
          .eq("status", "verified");
      }
      return r;
    });
  var timeout = new Promise(function (resolve) {
    setTimeout(function () { resolve(null); }, 6000);
  });
  return Promise.race([Promise.all([agentsQ, surveysQ]), timeout]).then(function (res) {
    if (!res) return finish(SEED_AGENTS.slice(), [], true);
    var aErr = res[0].error, sErr = res[1].error;
    var agents = (!aErr && res[0].data && res[0].data.length) ? res[0].data : SEED_AGENTS.slice();
    var surveys = (!sErr && res[1].data) ? res[1].data : [];
    return finish(agents, surveys, !!(aErr || sErr));
  }).catch(function () {
    return finish(SEED_AGENTS.slice(), [], true);
  });
}
function findAgent(agents, citySlug, slug) {
  for (var i = 0; i < agents.length; i++) {
    if (agents[i].city_slug === citySlug && agents[i].slug === slug) return agents[i];
  }
  return null;
}

/* --------------- Scoring engine: decay + Bayesian average --------------- */
/* Locked weights with N/A reweighting: a parameter marked not applicable
   (null) drops out and the remaining weights renormalise to 100%.
   Legacy rows that only carry the old fields (communication /
   overall_satisfaction) return null and never fabricate a score under
   the new methodology; computeScores skips them. */
var SCORE_WEIGHTS = [
  ["visa_support", 0.25], ["offer_quality", 0.25], ["fee_transparency", 0.20],
  ["counselling_quality", 0.15], ["post_admit_support", 0.15]
];
function surveyScore(s) {
  var sum = 0, wsum = 0;
  for (var i = 0; i < SCORE_WEIGHTS.length; i++) {
    var v = s[SCORE_WEIGHTS[i][0]];
    if (v === null || v === undefined) {
      /* post_admit_support falls back to the legacy column name only when
         the row is a Sprint 2 row (has offer/counselling fields). */
      if (SCORE_WEIGHTS[i][0] === "post_admit_support" && s.post_visa_support != null &&
          (s.offer_quality != null || s.counselling_quality != null)) v = s.post_visa_support;
      else continue;
    }
    sum += SCORE_WEIGHTS[i][1] * v; wsum += SCORE_WEIGHTS[i][1];
  }
  /* Require the always-applicable core (fee + counselling + offer) so a
     partial legacy row can never produce a score. */
  if (s.fee_transparency == null || s.counselling_quality == null || s.offer_quality == null) return null;
  return wsum > 0 ? (sum / wsum) : null;
}
function decayWeight(createdAt) {
  var ageDays = Math.max(0, (Date.now() - new Date(createdAt).getTime()) / 86400000);
  return Math.exp(-LAMBDA * ageDays);
}
function computeScores(surveys) {
  var byAgent = {}, gW = 0, gWS = 0;
  for (var i = 0; i < surveys.length; i++) {
    var s = surveys[i];
    if (!s.agent_id) continue;
    var sc = surveyScore(s);
    if (sc === null) continue; /* legacy/partial row: never fabricates a score */
    var w = decayWeight(s.created_at);
    if (!byAgent[s.agent_id]) byAgent[s.agent_id] = { v: 0, sumW: 0, sumWS: 0 };
    var b = byAgent[s.agent_id];
    b.v += 1; b.sumW += w; b.sumWS += w * sc;
    gW += w; gWS += w * sc;
  }
  var cGlobal = gW > 0 ? (gWS / gW) : null;
  var out = {};
  for (var id in byAgent) {
    var e = byAgent[id];
    out[id] = { v: e.v, R: e.sumW > 0 ? (e.sumWS / e.sumW) : null };
  }
  return { byAgent: out, cGlobal: cGlobal };
}
function studyScore(entry, cGlobal) {
  if (!entry || entry.R === null || cGlobal === null) return null;
  var v = entry.v, m = M_FLOOR;
  var s5 = (v / (v + m)) * entry.R + (m / (v + m)) * cGlobal;
  return Math.round(s5 * 20);
}
function scoreColor(sc) {
  /* Sample A bands: <50 seal, 50-69 marigold (dark for text), 70-84 ink-teal, 85+ verified green */
  return sc >= 85 ? "#177245" : (sc >= 70 ? "#1F6F6B" : (sc >= 50 ? "#1B4F9E" : "#A93420"));
}
function scoreBand(sc) { var lo = Math.floor(sc / 10) * 10; return lo + '\u2013' + Math.min(100, lo + 9); }
function paramBand(avg) { return avg >= 4 ? 'Strong' : (avg >= 3 ? 'Mixed' : 'Weak'); }
function scoreRing(sc, v, demo) {
  var C = 2 * Math.PI * 52;
  var shown = v >= 25 ? sc : (Math.floor(sc / 10) * 10 + 5);
  var off = C * (1 - Math.max(0, Math.min(100, shown)) / 100);
  var col = scoreColor(sc);
  var label = v >= 25 ? sc + '<span>/100</span>' : scoreBand(sc);
  return '<div class="ring-wrap"><svg class="ring" viewBox="0 0 124 124" role="img" aria-label="' + (v >= 25 ? 'StudyScore ' + sc + ' out of 100' : 'Early score band ' + scoreBand(sc)) + '">' +
    '<circle cx="62" cy="62" r="52" fill="none" stroke="#E0D9C8" stroke-width="10"></circle>' +
    '<circle cx="62" cy="62" r="52" fill="none" stroke="' + col + '" stroke-width="10" stroke-linecap="round" transform="rotate(-90 62 62)" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"></circle>' +
  '</svg><div class="ring-val" style="color:' + col + '">' + label + '</div></div>' +
  '<div class="ring-cap">' + (v >= 25 ? 'StudyScore' : 'Early score band') + ' &middot; based on ' + v + (demo ? ' simulated' : ' verified') + ' reviews' + (v >= 25 ? '' : ' &middot; exact score at 25+') + '</div>';
}
function tickRow(v) {
  var ticks = '';
  for (var i = 0; i < DISPLAY_FLOOR; i++) ticks += '<i' + (i < v ? ' class="on"' : '') + '></i>';
  return '<div class="tick-row" role="progressbar" aria-valuenow="' + v + '" aria-valuemin="0" aria-valuemax="' + DISPLAY_FLOOR + '" aria-label="' + v + ' of ' + DISPLAY_FLOOR + ' verified reviews needed">' + ticks + '</div>';
}
function progressHtml(v, demo) {
  return '<div class="progress-wrap">' + tickRow(v) +
    '<div class="progress-label">Not yet rated &middot; ' + v + ' of ' + DISPLAY_FLOOR + ' ' + (demo ? 'simulated' : 'verified') + ' reviews needed for an Early score</div></div>';
}
function scoreBlock(agent, scores, demo) {
  var e = scores.byAgent[agent.id];
  var v = e ? e.v : 0;
  if (v >= DISPLAY_FLOOR) {
    var sc = studyScore(e, scores.cGlobal);
    if (sc !== null) {
      var label = v >= 25 ? 'StudyScore' : 'Early score band';
      return '<div class="score-line"><span class="score-big" style="color:' + scoreColor(sc) + '">' + (v >= 25 ? sc : scoreBand(sc)) + '</span>' +
             '<span class="score-sub">' + label + ' &middot; based on ' + v + ' ' + (demo ? 'simulated' : 'verified') + ' reviews</span></div>';
    }
  }
  return progressHtml(v, demo);
}

/* Public identity mask: if individual review rows are ever rendered on the
   public interface, they MUST use this label. Note: identity columns are
   additionally unreadable by the anon key at the database grant level
   (safe_harbor_patch.sql), so no identity string can reach the client DOM.
   Schema note: this codebase stores 'university' and 'created_at' (there is
   no 'target_university'/'intake_season' column), so the mask derives its
   season tag from the review date. */
function maskedReviewLabel(survey) {
  var uni = "University withheld"; /* never publish university: too identifying in small cohorts */
  var when = "";
  if (survey && survey.created_at) {
    var d = new Date(survey.created_at);
    if (!isNaN(d.getTime())) {
      when = (d.getMonth() >= 7 ? "Fall " : (d.getMonth() >= 3 ? "Summer " : "Spring ")) + d.getFullYear();
    }
  }
  return "\uD83D\uDC64 Verified Student (" + uni + (when ? " \u2022 " + when : "") + ")";
}

/* ------------------------------ Directory ------------------------------ */
function allDestinations(agents) {
  var seen = {}, out = [];
  agents.forEach(function (a) {
    (a.destinations || []).forEach(function (d) { if (!seen[d]) { seen[d] = true; out.push(d); } });
  });
  return out.sort();
}
function cleanSummary(s) {
  return String(s || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\b(AGG|reverify|internal|TODO|TBD)\b[^.]*\.?/gi, " ")
    .replace(/\s*Provisional profile from public information\.?/gi, "")
    .replace(/\b(?:website|site|source|page)?\s*accessed\b[^.]*\.?/gi, " ")
    .replace(/\b(?:last\s+)?(?:checked|verified|updated)\s+(?:in\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4}\b\.?/gi, " ")
    .replace(/\s+/g, " ").trim();
}
function dedupeAgents(agents) {
  var seen = {}, out = [];
  (agents || []).forEach(function (a) {
    var key = String(a.name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + "|" + String(a.city_slug || a.city || "").toLowerCase();
    if (!key || seen[key]) return;
    seen[key] = true; out.push(a);
  });
  return out;
}
function agentCard(a, scores, rank, demo) {
  return '<article class="card card-hover agent-card">' +
    '<div class="file-head-card"><span>Agent file</span><span>' + esc((a.city || 'India-wide')).toUpperCase() + '</span></div>' +
    (rank ? '<span class="lb-rank">RANK #' + rank + '</span>' : '') +
    '<span class="badge-prov">Unclaimed &middot; Provisional</span>' +
    (demo && scores.byAgent[a.id] ? '<span class="badge-demo">Simulated Demo Data</span>' : '') +
    '<h3>' + esc(a.name) + '</h3>' +
    '<div class="loc">' + (a.city ? esc(a.city) + (a.state ? ', ' + esc(a.state) : '') + ', India' : 'India-wide') + '</div>' +
    (a.established ? '<span class="est-badge">Est. ' + esc(String(a.established)) + '</span>' : '') +
    scoreBlock(a, scores, demo) +
    (cleanSummary(a.summary) ? '<p class="agent-bio">' + esc(cleanSummary(a.summary)) + '</p>' : '') +
    '<div class="chiprow">' +
      (a.destinations || []).map(function (d) { return '<span class="chip">' + esc(d) + '</span>'; }).join('') +
    '</div>' +
    '<div class="card-actions"><a class="view-link card-main-link" href="' + profilePathOf(a) + '" aria-label="View profile for ' + esc(a.name) + '">View profile &#8594;</a>' +
    '<a class="view-link card-rate-link" href="/survey?agent=' + encodeURIComponent(a.slug) + '">Were you a student here? Rate them</a></div>' +
  '</article>';
}
function tokenMatch(query, text) {
  var toks = String(query || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  var hay = String(text || "").toLowerCase();
  return toks.every(function (tok) { return hay.indexOf(tok) !== -1; });
}
var dirRenderSeq = 0;
var dirPendingFilters = {};
function syncDirectoryUrl() {
  if (location.pathname !== "/agents") return;
  var q = (document.getElementById("dirSearch").value || "").trim();
  var dest = document.getElementById("dirDest").value || "";
  var cityEl = document.getElementById("dirCity");
  var city = cityEl ? (cityEl.value || "") : "";
  var sortEl = document.getElementById("dirSort");
  var sort = sortEl ? (sortEl.value || "closest") : "closest";
  var parts = [];
  if (q) parts.push("q=" + encodeURIComponent(q));
  if (dest) parts.push("dest=" + encodeURIComponent(dest));
  if (city) parts.push("city=" + encodeURIComponent(city));
  if (sort && sort !== "closest") parts.push("sort=" + encodeURIComponent(sort));
  history.replaceState(null, "", "/agents" + (parts.length ? "?" + parts.join("&") : ""));
}
function renderDirectory() {
  var grid = document.getElementById("dirGrid");
  var seq = ++dirRenderSeq;
  if (!cache.agents) { grid.setAttribute('aria-busy','true'); grid.innerHTML = skeletonCards(); }
  loadData(false).then(function (data) {
    if (seq !== dirRenderSeq) return; /* stale render: newer keystroke/filter wins */
    fillDestFilter(data.agents);
    fillCityFilter(data.agents);
    if (dirPendingFilters.dest != null) {
      var dEl = document.getElementById("dirDest");
      if (dEl && [].some.call(dEl.options, function(o){return o.value===dirPendingFilters.dest;})) dEl.value = dirPendingFilters.dest;
      dirPendingFilters.dest = null;
    }
    if (dirPendingFilters.city != null) {
      var cEl = document.getElementById("dirCity");
      if (cEl && [].some.call(cEl.options, function(o){return o.value===dirPendingFilters.city;})) cEl.value = dirPendingFilters.city;
      dirPendingFilters.city = null;
    }
    var q = (document.getElementById("dirSearch").value || "").toLowerCase();
    var dest = document.getElementById("dirDest").value || "";
    var cityEl = document.getElementById("dirCity");
    var city = cityEl ? (cityEl.value || "") : "";
    var sortEl = document.getElementById("dirSort");
    var sortMode = sortEl ? (sortEl.value || "closest") : "closest";
    var scores = computeScores(data.surveys);
    var list = dedupeAgents(data.agents).filter(function (a) {
      var text = ((a.name || "") + " " + (a.city || "") + " " + (a.state || "")).toLowerCase();
      return tokenMatch(q, text) &&
             (!dest || (a.destinations || []).indexOf(dest) !== -1) &&
             (!city || (a.city || "") === city);
    });
    function vOf(a) { var e = scores.byAgent[a.id]; return e ? e.v : 0; }
    function sOf(a) { var e = scores.byAgent[a.id]; return (e && e.v >= DISPLAY_FLOOR) ? studyScore(e, scores.cGlobal) : null; }
    list.sort(function (x, y) {
      if (sortMode === "name") return (x.name || "").localeCompare(y.name || "");
      /* closest to publishing: most verified reviews first */
      var dv = vOf(y) - vOf(x);
      return dv !== 0 ? dv : (x.name || "").localeCompare(y.name || "");
    });
    var countEl = document.getElementById("dirCount");
    if (countEl) countEl.textContent = list.length + (list.length === 1 ? " agent listed" : " agents listed") +
      " \u00b7 Early scores publish at " + DISPLAY_FLOOR + " verified reviews per agent" +
      (data.offline ? " \u00b7 Live directory temporarily unavailable \u2014 showing a sample list" : "");
    grid.removeAttribute('aria-busy');
    grid.innerHTML = list.length
      ? list.map(function (a) { return agentCard(a, scores, 0, data.demo); }).join("")
      : '<div class="dir-empty"><p>No agencies match that search yet.</p><p style="margin-top:12px;"><a href="/agents">Browse all agents</a> &middot; <a href="/survey">Rate an agent who is not listed</a></p><p style="margin-top:12px;">Run this agency? <a href="#" onclick="openAddAgencyModal();return false;">Add your agency</a> - free during launch.</p></div>';
  });
}
var CHECKLIST_QUESTIONS = [
  "What is your total fee, in writing - and what is not included?",
  "Which universities will you apply to for me, and why those?",
  "Who writes my SOP - me, or you? Will I see every draft?",
  "What happens to my money if my visa is refused?",
  "Will you show me the offer letter and fee receipt directly from the university?",
  "Who helps me after the visa - accommodation, banking, arrival?",
  "Can I speak to a student you sent last year?"
];
function checklistHtml() {
  return '<div class="card chk-card open" data-checklist aria-label="Before you pay: seven questions checklist">' +
    '<div class="chk-head-static"><span>Before you pay, ask these seven questions</span></div>' +
    '<div class="chk-body">' +
    '<p class="chk-sub">Tick each question once the agent has answered it in writing. A good agent will answer all seven.</p>' +
    CHECKLIST_QUESTIONS.map(function (q, i) {
      return '<label class="chk-row"><input type="checkbox" class="chk-item"><span><b>' + (i + 1) + '.</b> ' + esc(q) + '</span></label>';
    }).join("") +
    '<div class="chk-meter" aria-hidden="true"><div class="chk-fill"></div></div>' +
    '<div class="chk-flag" role="status">Not started - tick what the agent has answered in writing</div>' +
    '<div class="chk-actions">' +
      '<a class="btn btn-dark btn-sm" target="_blank" rel="noopener" href="https://wa.me/?text=' + encodeURIComponent("Before you pay a study abroad agent, ask these seven questions - studyscore.in/safety-checklist") + '">Share on WhatsApp</a>' +
      '<button type="button" class="btn btn-line btn-sm" data-chk-copy>Copy the checklist</button>' +
      '<button type="button" class="btn btn-line btn-sm" data-chk-print>Print</button>' +
    '</div><div class="fstatus" data-chk-status role="status"></div>' +
    '</div></div>';
}
function initChecklists(root) {
  (root || document).querySelectorAll("[data-checklist]").forEach(function (card) {
    if (card._chkInit) return; card._chkInit = true;
    var items = card.querySelectorAll(".chk-item");
    var fill = card.querySelector(".chk-fill"), flag = card.querySelector(".chk-flag");
    var update = function () {
      var done = 0; items.forEach(function (i) { if (i.checked) done++; });
      var pct = items.length ? Math.round(done / items.length * 100) : 0;
      if (fill) fill.style.width = pct + "%";
      if (!flag) return;
      if (done === 0) { flag.textContent = "Not started - tick what the agent has answered in writing"; flag.className = "chk-flag"; }
      else if (done < items.length) { flag.textContent = done + " of " + items.length + " answered - keep asking before you pay"; flag.className = "chk-flag risk-mid"; }
      else { flag.textContent = "All seven answered in writing - now check their StudyScore progress"; flag.className = "chk-flag risk-ok"; }
    };
    items.forEach(function (i) { i.addEventListener("change", update); }); update();
    var copy = card.querySelector("[data-chk-copy]"), status = card.querySelector("[data-chk-status]");
    if (copy) copy.addEventListener("click", function () {
      var text = "Before you pay a study abroad agent, ask these seven questions:\n" +
        CHECKLIST_QUESTIONS.map(function (q, i) { return (i + 1) + ". " + q; }).join("\n") + "\n- studyscore.in/safety-checklist";
      var done = function () { if (status) { status.className = "fstatus ok"; status.textContent = "Checklist copied. Share it with your family."; } };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done).catch(done); else done();
    });
    var print = card.querySelector("[data-chk-print]");
    if (print) print.addEventListener("click", function () { window.print(); });
  });
}
function initSafetyChecklist() { initChecklists(document); }
function setDirSegment(mode) {
  var v = document.getElementById("view-agents");
  if (!v) return;
  v.classList.toggle("seg-explore", mode === "explore");
  v.classList.toggle("seg-gateway", mode === "gateway");
  document.getElementById("segExplore").classList.toggle("active", mode === "explore");
  document.getElementById("segGateway").classList.toggle("active", mode === "gateway");
}
function initDirectoryControls() {
  var onChange = function () { syncDirectoryUrl(); renderDirectory(); };
  document.getElementById("dirSearch").addEventListener("input", onChange);
  document.getElementById("dirSearch").addEventListener("change", onChange);
  document.getElementById("dirDest").addEventListener("change", onChange);
  var city = document.getElementById("dirCity");
  if (city) city.addEventListener("change", onChange);
  var sort = document.getElementById("dirSort");
  if (sort) sort.addEventListener("change", onChange);
}
function fillCityFilter(agents) {
  var sel = document.getElementById("dirCity");
  if (!sel || sel.options.length > 1) return;
  var seen = {}, cities = [];
  agents.forEach(function (a) { if (a.city && !seen[a.city]) { seen[a.city] = true; cities.push(a.city); } });
  cities.sort().forEach(function (c) {
    var o = document.createElement("option");
    o.value = c; o.textContent = c;
    sel.appendChild(o);
  });
}
function fillDestFilter(agents) {
  var sel = document.getElementById("dirDest");
  if (sel.options.length > 1) return;
  allDestinations(agents).forEach(function (d) {
    var o = document.createElement("option");
    o.value = d; o.textContent = d;
    sel.appendChild(o);
  });
}

/* ---------------- Dynamic JSON-LD injection (LocalBusiness) ---------------- */
function clearDynamicSchema() {
  var old = document.getElementById("dyn-jsonld");
  if (old && old.parentNode) old.parentNode.removeChild(old);
}
function injectSchema(obj) {
  clearDynamicSchema();
  if (!obj) return;
  var s = document.createElement("script");
  s.type = "application/ld+json";
  s.id = "dyn-jsonld";
  s.text = JSON.stringify(obj);
  document.head.appendChild(s);
}
function agentSchemaLD(a) {
  return {
    "@context": "https://schema.org",
    "@type": "LocalBusiness",
    "name": a.name,
    "description": (a.summary || "") + " Provisional, unclaimed profile listed on StudyScore.",
    "address": { "@type": "PostalAddress", "addressLocality": a.city || "", "addressRegion": a.state || "", "addressCountry": "IN" },
    "knowsAbout": a.destinations || [],
    "url": profileUrl(a)
  };
}
function directorySchemaLD(agents) {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "name": "StudyScore Agent Directory",
    "description": "Provisional directory of study abroad agencies in India, compiled from public information by StudyScore.",
    "itemListElement": agents.map(function (a, i) {
      return { "@type": "ListItem", "position": i + 1, "item": agentSchemaLD(a) };
    })
  };
}

/* ------------------------------ Profile ------------------------------ */
function metricWidget(label, valueHtml, pending, waitLabel, note) {
  var body;
  if (!pending) {
    body = '<div class="mvalue">' + valueHtml + '</div>' +
           '<svg class="spark" viewBox="0 0 120 26" aria-hidden="true"><line x1="4" y1="20" x2="116" y2="20"></line></svg>' +
           '<div class="mnote">' + esc(note || "") + '</div>';
  } else {
    body = '<div class="mvalue pending">-</div>' +
           '<svg class="spark" viewBox="0 0 120 26" aria-hidden="true"><line x1="4" y1="20" x2="116" y2="20"></line></svg>' +
           '<div class="track"></div>' +
           '<div class="mwait">' + esc(waitLabel || "Awaiting verified student data") + '</div>' +
           '<div class="mnote">' + esc(note || "Unlocks after verified anonymous reviews") + '</div>';
  }
  return '<button type="button" class="metric" onclick="metricPing()" title="Published only from verified student reviews">' +
    '<div class="mlabel">' + esc(label) + '</div>' + body +
  '</button>';
}
function metricPing() {
  var el = document.getElementById("rateCta");
  if (!el) return;
  el.classList.remove("ping-gold");
  void el.offsetWidth;
  el.classList.add("ping-gold");
}
function renderProfile(citySlug, agentSlug) {
  var wrap = document.getElementById("profileWrap");
  wrap.setAttribute('aria-busy','true'); wrap.innerHTML = skeletonProfile();
  loadData(false).then(function (data) {
    var a = findAgent(data.agents, citySlug, agentSlug);
    if (!a) {
      wrap.innerHTML = '<div class="card" style="padding:32px;margin-bottom:96px;">' +
        '<h1 style="font-family:var(--font-display);font-weight:700;font-size:var(--type-h1);color:var(--color-text-strong);margin-bottom:8px;">Profile not found</h1>' +
        '<p style="color:var(--color-text-muted);">This agency is not in the directory yet. <a href="/agents" style="color:var(--color-action);">Browse the full directory</a>.</p></div>';
      document.title = "Profile not found | StudyScore";
      injectSchema(null);
      return;
    }
    var surveysForView = data.surveys;
    if (profileDestFilter) {
      surveysForView = data.surveys.filter(function (sv) {
        return sv.agent_id !== a.id || sv.destination === profileDestFilter;
      });
    }
    var scores = computeScores(surveysForView);
    var e = scores.byAgent[a.id];
    var v = e ? e.v : 0;
    var displayable = v >= DISPLAY_FLOOR ? studyScore(e, scores.cGlobal) : null;
    var demoTag = data.demo && v > 0;
    var master = null;
    if (a.master_agency_id) {
      for (var i = 0; i < data.agents.length; i++) {
        if (data.agents[i].id === a.master_agency_id) { master = data.agents[i]; break; }
      }
    }
    var mailClaim = "mailto:" + CONTACT_EMAIL + "?subject=" + encodeURIComponent("Claim profile: " + a.name + " (" + (a.city || "") + ")");

    var needed = Math.max(0, DISPLAY_FLOOR - v);
    var similar = dedupeAgents(data.agents || []).filter(function (x) {
      return x.id !== a.id && (x.city_slug || "") === (a.city_slug || "");
    }).slice(0, 3);
    var knownFacts = [
      a.city ? "Listed in " + a.city + (a.state ? ", " + a.state : "") : "Listed India-wide",
      (a.destinations && a.destinations.length) ? "Destinations listed: " + a.destinations.join(", ") : null,
      (a.services && a.services.length) ? "Services listed: " + a.services.join(", ") : null,
      cleanSummary(a.summary) ? cleanSummary(a.summary) : null
    ].filter(Boolean);
    /* Decision summary: strongest/weakest/fee only from real verified
       data at/above the display floor; otherwise honest unknown. */
    var PARAM_LABELS = { visa_support: "Visa support", offer_quality: "Offer quality",
      fee_transparency: "Fee transparency", counselling_quality: "Counselling quality",
      post_admit_support: "Post-admit support" };
    var paramAvg = {};
    if (displayable !== null) {
      SCORE_WEIGHTS.forEach(function (w) {
        var vals = surveysForView.filter(function (sv) {
          return sv.agent_id === a.id && sv[w[0]] != null;
        }).map(function (sv) { return sv[w[0]]; });
        if (vals.length) paramAvg[w[0]] = vals.reduce(function (x, y) { return x + y; }, 0) / vals.length;
      });
    }
    var paramKeys = Object.keys(paramAvg).sort(function (x, y) { return paramAvg[y] - paramAvg[x]; });
    var fmtParam = function (k) { return v >= 25 ? paramAvg[k].toFixed(1) + "/5" : paramBand(paramAvg[k]); };
    var strongest = paramKeys.length ? PARAM_LABELS[paramKeys[0]] + " (" + fmtParam(paramKeys[0]) + ")" : "Unknown yet";
    var weakest = paramKeys.length ? PARAM_LABELS[paramKeys[paramKeys.length - 1]] + " (" + fmtParam(paramKeys[paramKeys.length - 1]) + ")" : "Unknown yet";
    var feeSignal = paramAvg.fee_transparency != null ? fmtParam("fee_transparency") + " from verified students" : "Unknown yet: ask for every fee in writing";
    var decisionHtml =
      '<section class="card decision-card" aria-label="Decision summary">' +
        '<div class="kicker">Decide in 30 seconds</div>' +
        '<h2 style="margin:4px 0 0;">' + (displayable !== null
          ? (v >= 25 ? displayable + '/100 &middot; full StudyScore' : scoreBand(displayable) + ' &middot; Early score band') + ' from ' + v + ' verified reviews'
          : 'Not yet rated &middot; ' + v + ' of 10 verified reviews') + '</h2>' +
        '<p>Anonymous to the agent and public, verified by StudyScore. The agent sees this same aggregate in the same batch, with no preview or individual detail.</p>' +
        '<div class="decision-grid">' +
          '<div><div class="kicker">Strongest</div><p>' + esc(strongest) + '</p></div>' +
          '<div><div class="kicker">Weakest</div><p>' + esc(weakest) + '</p></div>' +
          '<div><div class="kicker">Fee transparency</div><p>' + esc(feeSignal) + '</p></div>' +
        '</div>' +
        (displayable !== null ? '' : '<p>Nothing here is estimated. Unknown stays unknown until 10 verified reviews publish an Early score. <a href="#profileNotifyForm">Set a score alert</a> and be first to know.</p>') +
        '<h3>Ask before you pay</h3><ul class="ask-list">' +
          '<li>What is your total fee, in writing, and what does it exclude?</li>' +
          '<li>Which universities will you apply to for me, and why those?</li>' +
          '<li>What happens to my money if the visa is refused?</li>' +
          '<li>Who exactly will handle my case, and how do I reach them?</li>' +
        '</ul><p style="margin-top:12px;"><a href="/safety-checklist">Full seven-question checklist</a> &middot; <a href="/trust">How scores are protected</a></p>' +
      '</section>';
    wrap.innerHTML =
      '<nav class="breadcrumbs" aria-label="Breadcrumb"><a href="/agents">Agents</a> / <a href="/agents/' + esc(a.city_slug || "national") + '">' + esc(a.city || "India-wide") + '</a> / <span>' + esc(a.name) + '</span></nav>' +
      '<section class="card pf-hero">' +
        '<div class="file-head"><span>Agent file &middot; ' + esc((a.city || 'India-wide')) + '</span><span>StudyScore record</span></div>' +
        '<span class="badge-prov">Unclaimed &middot; Provisional</span> ' +
        (demoTag ? '<span class="badge-demo">Simulated Demo Data</span>' : '') +
        '<h1>' + esc(a.name) + '</h1>' +
        '<div class="loc">' + (a.city ? esc(a.city) + (a.state ? ', ' + esc(a.state) : '') + ', India' : 'India-wide') + '</div>' +
        (displayable !== null ? scoreRing(displayable, v, data.demo) : scoreBlock(a, scores, data.demo)) +
        '<div class="chiprow" style="margin:12px 0 8px;">' +
          (a.destinations || []).map(function (d) {
            var sliceN = data.surveys.filter(function (sv) { return sv.agent_id === a.id && sv.destination === d; }).length;
            if (v < 25 || sliceN < 10 || (v - sliceN) < 10) return '<span class="chip" title="Destination slice suppressed until slice has 10+ and total 25+">' + esc(d) + '</span>';
            var on = profileDestFilter === d;
            return '<button type="button" class="chip chip-click' + (on ? ' chip-active' : '') + '" data-dest="' + esc(d) + '" title="Filter this profile\'s review statistics by destination">' + esc(d) + (on ? ' &#10005;' : '') + '</button>';
          }).join('') +
        '</div>' +
        '<div class="chiprow">' +
          (a.services || []).map(function (s) { return '<span class="chip chip-gold">' + esc(s) + '</span>'; }).join('') +
          (master ? '<span class="chip">Processing partner: ' + esc(master.name) + '</span>' : '') +
        '</div>' +
      '</section>' +

      '<div class="claim-panel">' +
        '<div class="claim-left">' +
          '<div>' +
            '<div class="claim-title">Unclaimed &middot; Not yet rated</div>' +
            '<div class="claim-sub">This profile is unclaimed. Its Early score band will publish in a batch at 10 verified reviews whether claimed or not; exact score only at 25+. Claim for factual profile control, neutral invite-all-students tools and right of reply. You will see the same public aggregate as families, at the same time, never individual reviews or identity. Claiming is free during launch; pays for tools, does not affect score.</div>' +
          '</div>' +
        '</div>' +
        '<button type="button" id="claimBtn" class="btn btn-dark btn-sm btn-claim" style="flex-shrink:0;text-align:center;">Is this your agency? Claim your profile</button>' +
      '</div>' +

      decisionHtml +
      '<div class="pf-grid">' +
        '<div>' +
          '<div class="kicker">StudyScore progress</div>' +
          '<div class="card" style="padding:24px;margin-bottom:24px;">' +
            (displayable !== null
              ? '<p style="font-size:var(--type-small);color:var(--color-text);">' + (v >= 25 ? 'Full StudyScore' : 'Early score') + ' based on ' + v + (data.demo ? ' simulated' : ' verified') + ' reviews.</p>'
              : '<p style="font-size:var(--type-small);color:var(--color-text);">Not yet rated. Progress is shown above; no score is estimated before 10 verified reviews.</p>') +
            '<p style="font-size:var(--type-body);font-weight:500;color:var(--color-text);margin-top:12px;">What the score measures: visa support (25%), offer quality (25%), fee transparency (20%), counselling quality (15%), and post-admit support (15%). Parameter breakdowns publish with the score - nothing is estimated before then.</p>' +
            '<p style="margin-top:16px;"><a href="/survey?agent=' + encodeURIComponent(a.slug) + '" class="btn btn-dark btn-sm">Rate this agency</a></p>' +
          '</div>' +

          '<div class="card about-card">' +
            '<div class="kicker">About (as publicly listed)</div>' +
            '<p>' + esc(cleanSummary(a.summary)) + '</p>' +
          '</div>' +

          '<div class="known-grid">' +
            '<div class="card" style="padding:24px;"><div class="kicker">What is known</div><ul>' +
              (knownFacts.length ? knownFacts.map(function (f) { return '<li>' + esc(f) + '</li>'; }).join("") : '<li>Name and city as publicly listed.</li>') +
            '</ul></div>' +
            '<div class="card" style="padding:24px;"><div class="kicker">Not known yet</div><ul>' +
              (displayable !== null
                ? '<li>Parameter detail beyond the published score.</li><li>Whether recent reviews move the score up or down.</li>'
                : '<li>No verified score yet - ' + needed + ' more verified review' + (needed === 1 ? '' : 's') + ' needed for an Early score.</li><li>Fee transparency, offer quality and visa support as students experienced them.</li><li>Nothing here is estimated. Unknown stays unknown until students verify it.</li>') +
            '</ul></div>' +
          '</div>' +
          '<div class="card" style="padding:24px;margin-bottom:24px;"><h3 style="margin-top:0;">Be first to know ' + esc(a.name) + '&rsquo;s score</h3>' +
            '<form id="profileNotifyForm" novalidate><div class="profile-notify">' +
            '<div><label for="profileNotifyContact">WhatsApp number or email</label><input id="profileNotifyContact" class="field" type="text" placeholder="Where should we send it?" required></div>' +
            '<button type="submit" class="btn btn-dark">Notify me</button></div>' +
            '<div id="profileNotifyStatus" class="fstatus" role="status"></div>' +
            '<p class="fineprint">Only for this notification. Never shared with the agency.</p></form></div>' +
          (similar.length ? '<div class="card" style="padding:24px;margin-bottom:24px;"><div class="kicker">Similar agents in ' + esc(a.city || "India") + '</div><div class="similar-list">' +
            similar.map(function (x) { var xe = scores.byAgent[x.id]; var xv = xe ? xe.v : 0;
              return '<a href="' + profilePathOf(x) + '"><span>' + esc(x.name) + '</span><span>' + (xv >= DISPLAY_FLOOR ? 'Score published' : xv + ' of 10 verified reviews') + ' &#8594;</span></a>'; }).join("") +
            '</div></div>' : '') +
          '<div class="card rate-card" id="rateCta">' +
            '<h3>Used this agency? Your review builds the score.</h3>' +
            '<p>Ratings on StudyScore come only from verified, anonymous student reviews. 3 minutes. No login. No agent ever sees who you are.</p>' +
            '<a href="/survey?agent=' + encodeURIComponent(a.slug) + '" class="btn btn-dark btn-sm">Rate this agency (3 min, anonymous) &#8594;</a>' +
          '</div>' +
        '</div>' +

        '<aside class="pf-aside">' +
          checklistHtml() +
          '<div class="card lm-card">' +
            '<h3>Free Safety Playbook</h3>' +
            '<p class="lm-copy">The 2026 Study Abroad Safety Playbook - 10 checks before you pay any agent. This profile is unclaimed, so StudyScore does not route messages to ' + esc(a.name) + '.</p>' +
            '<p style="margin-top:12px;"><a href="' + PLAYBOOK_URL + '" download="studyscore-playbook-2026.pdf" class="btn btn-dark btn-sm">Download the free playbook</a></p>' +
          '</div>' +
        '</aside>' +
      '</div>' +
      '<div class="sticky-actions" aria-label="Profile actions">' +
        '<a class="btn btn-line" href="#profileNotifyForm">Notify me</a>' +
        '<a class="btn btn-dark" href="/survey?agent=' + encodeURIComponent(a.slug) + '">Rate</a>' +
        '<button type="button" class="btn btn-line" id="claimBtnSticky">Claim</button>' +
      '</div>';

    var cbtn = document.getElementById("claimBtn");
    if (cbtn) cbtn.addEventListener("click", function () { openClaimModal(a); });
    var cbtn2 = document.getElementById("claimBtnSticky");
    if (cbtn2) cbtn2.addEventListener("click", function () { openClaimModal(a); });
    var pnf = document.getElementById("profileNotifyForm");
    if (pnf) pnf.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var contact = document.getElementById("profileNotifyContact").value.trim();
      var st = document.getElementById("profileNotifyStatus");
      var setSt = function (k, m) { st.className = "fstatus " + k; st.textContent = m; };
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) && !/^[+]?[0-9][0-9 -]{8,14}$/.test(contact)) {
        setSt("err", "Please enter a valid WhatsApp number or email."); return;
      }
      if (!sb || SANDBOX) { setSt("ok", "Email " + CONTACT_EMAIL + " and we will add you manually - nothing has been stored yet."); return; }
      sb.from("score_notifications").insert([{ agent_name: a.name, contact: contact, source_page: profilePathOf(a) }])
        .then(function (res) {
          if (res.error) { setSt("ok", "Email " + CONTACT_EMAIL + " and we will add you manually - nothing has been stored yet."); return; }
          setSt("ok", "Done. You will be first to know when " + a.name + "'s score publishes."); pnf.reset();
        }).catch(function () { setSt("err", "Could not save just now. Please retry."); });
    });
    initChecklists(wrap);
    var chipBtns = wrap.querySelectorAll(".chip-click");
    for (var ci = 0; ci < chipBtns.length; ci++) {
      chipBtns[ci].addEventListener("click", function () {
        var d = this.getAttribute("data-dest") || "";
        profileDestFilter = (profileDestFilter === d) ? "" : d;
        wrap.classList.remove("fade-swap");
        void wrap.offsetWidth;
        wrap.classList.add("fade-swap");
        renderProfile(citySlug, agentSlug);
      });
    }
    setMeta(a.name + (a.city && a.name.toLowerCase().indexOf(a.city.toLowerCase()) === -1 ? " " + a.city : "") + " - Student Reviews & StudyScore",
      "Verified anonymous student reviews for " + a.name + " in " + (a.city || "India") + ". No paid placements. Early scores publish at 10 verified reviews.",
      profilePathOf(a));
    injectSchema(agentSchemaLD(a));
  });
}

/* ---------------- Enterprise claim capture (profile_claims) ----------------
   Vanilla fetch() POST to the Supabase REST endpoint. Requires the
   'profile_claims' table + anon INSERT policy (see claims_setup.sql).
   agent_id is sent only for live database agents; local seed/demo ids
   are placeholder UUIDs, so only slug + name are sent for them. */
var claimAgent = null;
var FREE_MAIL_RX = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|rediffmail|protonmail|icloud|aol)\./i;
function claimShowStep(n) {
  document.getElementById("claimStep1").style.display = n === 1 ? "" : "none";
  document.getElementById("claimStep2").style.display = n === 2 ? "" : "none";
}
function claimSaveDraft() {
  try {
    var method = document.querySelector("input[name=clMethod]:checked");
    localStorage.setItem("studyscore_claim_draft", JSON.stringify({
      slug: claimAgent ? claimAgent.slug : "",
      name: document.getElementById("clName").value,
      email: document.getElementById("clEmail").value,
      mobile: document.getElementById("clMobile").value,
      method: method ? method.value : "domain-email",
      detail: document.getElementById("clVerifyDetail").value
    }));
  } catch (e) {}
}
function openClaimModal(a) {
  claimAgent = a;
  document.getElementById("claimAgentLine").textContent =
    "Claiming: " + a.name + (a.city ? " (" + a.city + ")" : "") + " - free during launch";
  var st = document.getElementById("clStatus");
  st.className = "fstatus"; st.textContent = "";
  claimShowStep(1);
  try {
    var draft = JSON.parse(localStorage.getItem("studyscore_claim_draft") || "null");
    if (draft && draft.slug === a.slug) {
      document.getElementById("clName").value = draft.name || a.name;
      document.getElementById("clEmail").value = draft.email || "";
      document.getElementById("clMobile").value = draft.mobile || "";
      document.getElementById("clVerifyDetail").value = draft.detail || "";
      document.querySelectorAll("input[name=clMethod]").forEach(function (r) { r.checked = r.value === draft.method; });
      if (draft.email) st.textContent = "Welcome back - your saved progress is restored.";
    } else {
      document.getElementById("clName").value = a.name;
    }
  } catch (e) { document.getElementById("clName").value = a.name; }
  openModalEl("claimOv");
}
function closeClaimModal() { closeModalEl("claimOv"); }
function setClaimStatus(kind, msg) {
  var st = document.getElementById("clStatus");
  st.className = "fstatus " + (kind === "ok" ? "ok" : "err");
  st.textContent = msg;
  if (msg) st.scrollIntoView({ behavior: "smooth", block: "center" });
}
function claimValidateStep1() {
  var nameEl = document.getElementById("clName"), emailEl = document.getElementById("clEmail");
  var nameOk = !!nameEl.value.trim();
  var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailEl.value.trim());
  nameEl.setAttribute("aria-invalid", nameOk ? "false" : "true");
  emailEl.setAttribute("aria-invalid", emailOk ? "false" : "true");
  if (!nameOk) { setClaimStatus("err", "Please add the agency name."); nameEl.focus(); return false; }
  if (!emailOk) { setClaimStatus("err", "Please add a valid work email, e.g. name@yourcompany.com."); emailEl.focus(); return false; }
  setClaimStatus("ok", ""); return true;
}
function claimMailtoFallback(payload) {
  window.location.href = "mailto:" + CONTACT_EMAIL +
    "?subject=" + encodeURIComponent("Profile claim: " + payload.agent_name) +
    "&body=" + encodeURIComponent(
      "Agency: " + payload.agent_name + "\nCorporate name: " + payload.corporate_name +
      "\nBusiness email: " + payload.business_email + "\nVerification: " + (payload.registration_id || "-") +
      "\nProfile: " + payload.page_url);
}
function submitClaim() {
  var f = document.getElementById("claimForm");
  var btn = document.getElementById("clBtn");
  if (f.website && f.website.value) {          /* honeypot */
    setClaimStatus("ok", "Thank you. Your claim has been recorded for verification.");
    return;
  }
  var name = document.getElementById("clName").value.trim();
  var email = document.getElementById("clEmail").value.trim();
  var mobile = document.getElementById("clMobile").value.trim();
  var methodEl = document.querySelector("input[name=clMethod]:checked");
  var method = methodEl ? methodEl.value : "domain-email";
  var detail = document.getElementById("clVerifyDetail").value.trim();
  var regId = method + (detail ? ": " + detail : "") + (mobile ? " | mobile: " + mobile : "");
  if (!claimAgent || !claimValidateStep1()) { claimShowStep(1); return; }
  var payload = {
    agent_id: SEED_AGENT_IDS[claimAgent.id] ? null : claimAgent.id,
    agent_slug: claimAgent.slug,
    agent_name: claimAgent.name,
    corporate_name: name,
    business_email: email,
    registration_id: regId,
    page_url: profileUrl(claimAgent),
    status: "new"
  };
  if (SANDBOX) {
    sandboxInsert("profile_claims", payload);
    f.reset();
    setClaimStatus("ok", "Sandbox mode: claim stored locally on this device only.");
    return;
  }
  if (!sb) { claimMailtoFallback(payload); setClaimStatus("ok", "An email draft has been opened with your claim. Press send in your mail app to complete it."); return; }
  btn.disabled = true;
  fetch(SUPABASE_URL + "/rest/v1/profile_claims", {
    method: "POST",
    headers: {
      "apikey": SUPABASE_ANON_KEY,
      "Authorization": "Bearer " + SUPABASE_ANON_KEY,
      "Content-Type": "application/json",
      "Prefer": "return=minimal"
    },
    body: JSON.stringify(payload)
  }).then(function (res) {
    btn.disabled = false;
    if (!res.ok) {
      return res.text().then(function (t) {
        console.error("StudyScore: claim insert failed", res.status, t);
        setClaimStatus("err", "We could not record your claim right now (HTTP " + res.status + "). An email draft has been opened instead.");
        claimMailtoFallback(payload);
      });
    }
    f.reset(); try { localStorage.removeItem("studyscore_claim_draft"); } catch (e) {}
    document.getElementById("clEmailWarn").style.display = "none"; claimShowStep(1);
    setClaimStatus("ok", "Claim received. Our verification team reviews every claim manually and will contact you on the business email provided.");
  }).catch(function (err) {
    btn.disabled = false;
    console.error("StudyScore: claim submit crashed", err);
    setClaimStatus("err", "Network error - an email draft has been opened with your claim instead.");
    claimMailtoFallback(payload);
  });
}

/* ---------------- Add agency (self-listing request) ----------------
   Reuses insert-only profile_claims: agent_id null, agent_slug prefixed
   "listing-request:" so requests are distinguishable from claims of
   existing profiles; extra fields packed into registration_id.
   FLAG before launch: confirm agent_slug/agent_id nullability + anon
   INSERT policy allow this shape, else add dedicated listing_requests
   table (migration proposed in report, not applied). */
function openAddAgencyModal() {
  var st = document.getElementById("adStatus");
  st.className = "fstatus"; st.textContent = "";
  openModalEl("addOv");
}
function closeAddAgencyModal() { closeModalEl("addOv"); }
function setAddStatus(kind, msg) {
  var st = document.getElementById("adStatus");
  st.className = "fstatus " + (kind === "ok" ? "ok" : "err");
  st.textContent = msg;
  if (msg) st.scrollIntoView({ behavior: "smooth", block: "center" });
}
function addSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}
function submitAddAgency() {
  var f = document.getElementById("addForm");
  var btn = document.getElementById("adBtn");
  if (f.hp_field && f.hp_field.value) {          /* honeypot */
    setAddStatus("ok", "Thank you. Your listing request has been recorded for review.");
    return;
  }
  var v = function (id) { return document.getElementById(id).value.trim(); };
  var name = v("adName"), city = v("adCity"), website = v("adWebsite"),
      contact = v("adContact"), email = v("adEmail"), mobile = v("adMobile"),
      years = v("adYears"), dest = v("adDest");
  var checks = [
    ["adName", name.length >= 2, "Please add the agency name."],
    ["adCity", !!city, "Please add the city your agency operates from."],
    ["adWebsite", /^(https?:\/\/)?[^\s.]+\.[^\s]{2,}$/.test(website), "Please add your agency website, e.g. youragency.com."],
    ["adContact", contact.length >= 2, "Please add your name."],
    ["adEmail", /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Please add a valid work email, e.g. name@yourcompany.com."],
    ["adMobile", /^[+]?[0-9][0-9 -]{8,14}$/.test(mobile), "Please add a valid mobile / WhatsApp number."]
  ];
  for (var i = 0; i < checks.length; i++) {
    var el = document.getElementById(checks[i][0]);
    el.setAttribute("aria-invalid", checks[i][1] ? "false" : "true");
    if (!checks[i][1]) { setAddStatus("err", checks[i][2]); el.focus(); return; }
  }
  if (!document.getElementById("adConsent").checked) {
    setAddStatus("err", "Please confirm you represent this agency and agree to be contacted about the listing.");
    document.getElementById("adConsent").focus(); return;
  }
  var detail = "LISTING REQUEST | city: " + city + " | website: " + website +
    " | contact: " + contact + " | mobile: " + mobile +
    (years ? " | years: " + years : "") + (dest ? " | destinations: " + dest : "") +
    " | consent: yes";
  var payload = {
    agent_id: null,
    agent_slug: "listing-request:" + addSlug(name),
    agent_name: name,
    corporate_name: name,
    business_email: email,
    registration_id: detail,
    page_url: window.location.origin + "/for-agents",
    status: "new"
  };
  var success = "Listing request received. We review every request manually and will contact you on your work email to verify you represent the agency. Listing is free during launch; a score is never for sale \u2014 your Early score publishes at 10 verified student reviews.";
  if (SANDBOX) {
    sandboxInsert("profile_claims", payload);
    f.reset(); setAddStatus("ok", "Sandbox mode: listing request stored locally on this device only. " + success);
    return;
  }
  if (!sb) {
    window.location.href = "mailto:" + CONTACT_EMAIL +
      "?subject=" + encodeURIComponent("Add my agency: " + name) +
      "&body=" + encodeURIComponent(detail + "\nWork email: " + email);
    setAddStatus("ok", "An email draft has been opened with your listing request. Press send in your mail app to complete it.");
    return;
  }
  btn.disabled = true;
  fetch(SUPABASE_URL + "/rest/v1/profile_claims", {
    method: "POST",
    headers: {
      "apikey": SUPABASE_ANON_KEY,
      "Authorization": "Bearer " + SUPABASE_ANON_KEY,
      "Content-Type": "application/json",
      "Prefer": "return=minimal"
    },
    body: JSON.stringify(payload)
  }).then(function (res) {
    btn.disabled = false;
    if (!res.ok) {
      return res.text().then(function (t) {
        console.error("StudyScore: listing request insert failed", res.status, t);
        setAddStatus("err", "We could not record your request right now (HTTP " + res.status + "). Please email " + CONTACT_EMAIL + " and we will add you manually.");
      });
    }
    f.reset();
    setAddStatus("ok", success);
  }).catch(function (err) {
    btn.disabled = false;
    console.error("StudyScore: listing request submit crashed", err);
    setAddStatus("err", "Network error. Please try again, or email " + CONTACT_EMAIL + ".");
  });
}

/* ------------- Global Scholar Guardian success overlay ------------- */
function openGuardianOverlay() { openModalEl("guardianOv"); }
function closeGuardianOverlay() {
  closeModalEl("guardianOv");
  var f = document.getElementById("mainSurveyForm");
  if (f) f.classList.remove("fade-out");
}

/* ============ SEQUENCE 2: survey ingestion + client anti-fraud ============ */
/* Translate a Supabase error into an actionable, visible message instead of
   a generic one, so real deployment problems (missing table, missing RLS
   policy, bad project URL) can actually be diagnosed. */
function sbErrText(e) {
  var code = e && e.code ? String(e.code) : "";
  var msg  = e && e.message ? e.message : "unknown error";
  var hint = "";
  if (code === "42P01" || code.indexOf("PGRST2") === 0 || /schema cache/i.test(msg)) {
    hint = " The 'surveys' table was not found - run the setup SQL from the comment block at the top of this file in the Supabase SQL editor.";
  } else if (code === "42501" || /row-level security/i.test(msg)) {
    hint = " Row-level security blocked the insert - create the 'public insert pending surveys' policy from the setup SQL.";
  } else if (code === "23503") {
    hint = " The selected agency id does not exist in the agents table.";
  } else if (code === "22P02") {
    hint = " The agency id sent is not a valid UUID.";
  } else if (code === "401" || code === "PGRST301" || /JWT|api key/i.test(msg)) {
    hint = " The anon API key was rejected - re-copy it from Supabase dashboard > Settings > API.";
  }
  return "We could not save your review." + hint + " [" + (code ? code + ": " : "") + msg + "]";
}
function setSrvStatus(kind, msg) {
  var status = document.getElementById("srvStatus");
  status.className = "fstatus " + (kind === "ok" ? "ok" : "err");
  status.textContent = msg;
}
/* SHA-256 of the ORIGINAL file bytes: stable 64-char hex fingerprint.
   Runs locally in the browser via Web Crypto (requires https). */
function hashFileSHA256(file) {
  return file.arrayBuffer().then(function (buf) {
    return crypto.subtle.digest("SHA-256", buf);
  }).then(function (digest) {
    var bytes = new Uint8Array(digest), hex = "";
    for (var i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
  });
}
/* Canvas downscale for images (max edge 1280px, JPEG q0.8) to cut
   storage costs. PDFs and small images pass through unchanged. */
function downscaleImage(file) {
  if (!file.type || file.type.indexOf("image/") !== 0) return Promise.resolve(file);
  return new Promise(function (resolve) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      var maxEdge = 1280;
      var w = img.naturalWidth, h = img.naturalHeight;
      if (Math.max(w, h) <= maxEdge) { URL.revokeObjectURL(url); resolve(file); return; }
      var scale = maxEdge / Math.max(w, h);
      var cw = Math.round(w * scale), ch = Math.round(h * scale);
      var canvas = document.createElement("canvas");
      canvas.width = cw; canvas.height = ch;
      canvas.getContext("2d").drawImage(img, 0, 0, cw, ch);
      canvas.toBlob(function (blob) {
        URL.revokeObjectURL(url);
        resolve(blob || file);
      }, "image/jpeg", 0.8);
    };
    img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}
/* ================= Sprint 2: rating-first survey (SS-09..SS-12) =================
   Rating first, identity last. Steps 1-2 collect no identity detail.
   Analytics (SS-12): anonymous funnel events only - event name, a random
   per-page-load session id, agency slug, timestamp. No identity, no free
   text. Events go to dataLayer/console and, when the review_events table
   exists (see supabase/migrations/20261217_sprint2_survey.sql), to
   Supabase; every failure is swallowed so analytics can never break the
   survey. Read funnel numbers in Supabase: select event_name, count(*)
   from review_events group by 1; completion = submit/survey_start,
   verification = email_verified/submit. */
var srvSessionId = "s" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
function trackEvent(name, meta) {
  try {
    var payload = { event_name: name, session_id: srvSessionId, agent_slug: (meta && meta.agent_slug) || null, metadata: meta || {} };
    if (window.dataLayer) window.dataLayer.push(Object.assign({ event: name }, payload));
    if (window.console && console.info) console.info("[studyscore-event]", name, payload);
    if (SANDBOX) { sandboxInsert("review_events", payload); return; }
    if (sb) {
      sb.from("review_events").insert(payload).then(function () {}, function () {});
    }
  } catch (e) { /* analytics must never break the survey */ }
}

var SRV_QUESTIONS = [
  { key: "counselling_quality", title: "Counselling quality", weight: 15, na: false,
    text: "How good was the advice on courses, universities, and your chances?" },
  { key: "fee_transparency", title: "Fee transparency", weight: 20, na: false,
    text: "Were all charges explained upfront, with no surprises later?" },
  { key: "offer_quality", title: "Offer quality", weight: 25, na: false,
    text: "Did you get offers from universities that genuinely fit your profile and budget?" },
  { key: "visa_support", title: "Visa support", weight: 25, na: true,
    text: "How well did they prepare your visa file and interview?" },
  { key: "post_admit_support", title: "Post-admit support", weight: 15, na: true,
    text: "After your visa, did they help with accommodation, loans, forex, and departure?" }
];
var srvState = {
  step: 0, started: false, agentId: "", agentSlug: "", agentName: "",
  stage: "", recommend: "", ratings: {}, na: {}
};
SRV_QUESTIONS.forEach(function (q) { srvState.ratings[q.key] = 0; srvState.na[q.key] = false; });

function srvEl(id) { return document.getElementById(id); }
function srvShowStep(n) {
  srvState.step = n;
  srvEl("mainSurveyForm").style.display = n >= 1 && n <= 3 ? "" : "none";
  srvEl("srvThanks").style.display = n === 4 ? "" : "none";
  [1, 2, 3].forEach(function (i) {
    var el = srvEl("srvStep" + i);
    if (el) el.style.display = i === n ? "" : "none";
  });
  if (n >= 1 && n <= 3) {
    srvEl("srvStepLabel").textContent = "Step " + n + " of 3";
    srvEl("srvProgressFill").style.width = (n * 33.333) + "%";
  }
  srvEl("srvStepError").style.display = "none";
  var view = srvEl("view-survey");
  if (view && n > 0 && view.classList.contains("active") && srvState.started) view.scrollIntoView({ behavior: "smooth", block: "start" });
}
function srvError(msg, focusId) {
  var e = srvEl("srvStepError");
  e.textContent = msg;
  e.style.display = "block";
  if (focusId && srvEl(focusId)) srvEl(focusId).focus();
  e.scrollIntoView({ behavior: "smooth", block: "center" });
}

function srvRenderStars() {
  var host = srvEl("srvStars");
  host.innerHTML = SRV_QUESTIONS.map(function (q) {
    var stars = "";
    for (var v = 1; v <= 5; v++) {
      stars += '<button type="button" class="srv-star' + (srvState.ratings[q.key] >= v ? " on" : "") +
        '" data-q="' + q.key + '" data-v="' + v + '" role="radio" aria-checked="' + (srvState.ratings[q.key] === v) +
        '" aria-label="' + q.title + ": " + v + ' of 5">&#9733;</button>';
    }
    return '<div class="srv-q' + (srvState.na[q.key] ? " is-na" : "") + '" id="srvQ-' + q.key + '">' +
      '<div class="srv-q-head"><span class="srv-q-title">' + q.title + '</span>' +
      '<span class="wtag">' + q.weight + '% of score</span></div>' +
      '<p class="srv-q-text">' + q.text + '</p>' +
      '<div class="srv-stars" role="radiogroup" aria-label="' + q.title + '">' + stars +
      (q.na ? '<button type="button" class="srv-na" data-na="' + q.key + '" aria-pressed="' + srvState.na[q.key] + '">Not applicable</button>' : "") +
      '</div><div class="srv-star-ends"><span>1 &middot; Very poor</span><span>5 &middot; Excellent</span></div></div>';
  }).join("");
  host.querySelectorAll(".srv-star").forEach(function (b) {
    b.addEventListener("click", function () {
      var k = b.getAttribute("data-q");
      srvState.ratings[k] = parseInt(b.getAttribute("data-v"), 10);
      srvState.na[k] = false;
      srvRenderStars();
    });
  });
  host.querySelectorAll(".srv-na").forEach(function (b) {
    b.addEventListener("click", function () {
      var k = b.getAttribute("data-na");
      srvState.na[k] = !srvState.na[k];
      if (srvState.na[k]) srvState.ratings[k] = 0;
      srvRenderStars();
    });
  });
}

function srvAgentOptions(filter) {
  var agents = (cache.agents && cache.agents.length) ? cache.agents : SEED_AGENTS;
  var q = (filter || "").toLowerCase();
  return agents.filter(function (a) {
    return tokenMatch(q, a.name + " " + (a.city || "") + " " + (a.state || ""));
  });
}
function srvRenderAgentList(filter) {
  var list = srvEl("srvAgentList");
  var opts = srvAgentOptions(filter);
  list.innerHTML = opts.length
    ? opts.map(function (a) {
        return '<button type="button" class="srv-combo-opt" role="option" data-id="' + esc(a.id) +
          '" data-slug="' + esc(a.slug) + '" data-name="' + esc(a.name) + '" data-city="' + esc(a.city || "") + '">' +
          esc(a.name) + (a.city ? ' <small>(' + esc(a.city) + ')</small>' : "") + "</button>";
      }).join("")
    : '<div class="srv-combo-opt" aria-disabled="true">No match - use &ldquo;My agent isn&rsquo;t listed&rdquo; below.</div>';
  list.style.display = "";
  srvEl("srvAgentSearch").setAttribute("aria-expanded", "true");
  list.querySelectorAll(".srv-combo-opt[data-id]").forEach(function (b) {
    b.addEventListener("click", function () {
      srvSelectAgent(b.getAttribute("data-id"), b.getAttribute("data-slug"),
        b.getAttribute("data-name"), b.getAttribute("data-city"));
    });
  });
}
function srvSelectAgent(id, slug, name, city) {
  srvState.agentId = id; srvState.agentSlug = slug; srvState.agentName = name;
  srvEl("srvAgentSearch").value = name + (city ? " (" + city + ")" : "");
  srvEl("srvAgentList").style.display = "none";
  srvEl("srvAgentSearch").setAttribute("aria-expanded", "false");
  srvEl("unlistedAgentWrapper").style.display = "none";
  var cw = srvEl("srvCityWrap"); if (cw) cw.style.display = "";
  srvEl("srvAgentChosen").textContent = "Selected: " + name + (city ? ", " + city : "") + ". You can change this by typing again.";
  if (city && !srvEl("srvCity").value) srvEl("srvCity").value = city;
}
function srvSelectUnlisted() {
  srvState.agentId = "UNLISTED"; srvState.agentSlug = ""; srvState.agentName = "";
  srvEl("srvAgentList").style.display = "none";
  srvEl("unlistedAgentWrapper").style.display = "block";
  srvEl("srvAgentChosen").textContent = "Adding a new agency \u2014 your review still counts once verified.";
  srvEl("srvAgentSearch").value = "";
  var cityWrap = srvEl("srvCityWrap"); if (cityWrap) cityWrap.style.display = "none";
  srvEl("srvUnlistedName").focus();
}

function srvClearError() { var e = srvEl("srvStepError"); if (e) { e.style.display = "none"; e.textContent = ""; } }
function srvValidateStep1() {
  if (!srvState.agentId) { srvError("Please choose your agency from the list, or tap \u201CMy agent isn\u2019t listed\u201D.", "srvAgentSearch"); return false; }
  if (srvState.agentId === "UNLISTED") {
    if (!srvEl("srvUnlistedName").value.trim() || !srvEl("srvUnlistedCity").value.trim()) {
      srvError("Please add the agency name and branch city so your review counts for the right agency.", "srvUnlistedName"); return false;
    }
  }
  if (!srvEl("srvCity").value.trim() && srvState.agentId === "UNLISTED") srvEl("srvCity").value = srvEl("srvUnlistedCity").value.trim();
  if (!srvEl("srvCity").value.trim()) { srvError("Please add the city / branch you used.", "srvCity"); return false; }
  if (!srvEl("srvDest").value) { srvError("Please choose your destination country.", "srvDest"); return false; }
  if (!srvEl("srvIntake").value) { srvError("Please choose your intake year.", "srvIntake"); return false; }
  if (!srvState.stage) { srvError("Please tell us how far you got with this agency."); return false; }
  return true;
}
function srvValidateStep2() {
  for (var i = 0; i < SRV_QUESTIONS.length; i++) {
    var q = SRV_QUESTIONS[i];
    if (!srvState.na[q.key] && !srvState.ratings[q.key]) {
      srvError("Please rate " + q.title.toLowerCase() + (q.na ? ", or mark it Not applicable." : "."));
      var el = srvEl("srvQ-" + q.key);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      return false;
    }
  }
  if (!srvState.recommend) { srvError("One last tap: would you recommend this agent to your younger sibling?"); return false; }
  return true;
}

function initSurveyView(preselectSlug) {
  loadData(false).then(function (data) {
    if (preselectSlug) {
      var match = null;
      (data.agents || []).forEach(function (a) { if (a.slug === preselectSlug) match = a; });
      if (match && !srvState.agentId) srvSelectAgent(match.id, match.slug, match.name, match.city || "");
    }
  });
  /* Returning from the verification email link (?verified=1#/survey). */
  if (!srvState._verifiedTracked && (/[?&]verified=1/.test(location.search) || /error|expired/i.test(location.search + location.hash))) {
    srvState._verifiedTracked = true;
    var banner = srvEl("srvVerifiedBanner");
    banner.style.display = "";
    if (/expired|otp_expired/i.test(location.search + location.hash)) {
      banner.innerHTML = "<b>That verification link has expired.</b> Submit again is not needed - email <a href=\"mailto:" + CONTACT_EMAIL + "\">" + CONTACT_EMAIL + "</a> and we will send a fresh link, or use Resend after submitting. Your review counts only once verified.";
    } else if (/error/i.test(location.search + location.hash)) {
      banner.innerHTML = "<b>That verification link did not work.</b> It may have expired or already been used. If you already verified, you are done - tapping again changes nothing. Otherwise email <a href=\"mailto:" + CONTACT_EMAIL + "\">" + CONTACT_EMAIL + "</a> for a fresh link.";
    } else {
      trackEvent("email_verified", {});
      banner.innerHTML = "<b>Email verified.</b> Thank you - once moderation checks pass, your review counts toward the agency&rsquo;s StudyScore. Early scores publish at 10 verified reviews. Already verified earlier? Then this tap changed nothing, which is exactly right.";
    }
  }
}

function srvUuid() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    var r = Math.random() * 16 | 0, v = c === "x" ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}
/* Client-side duplicate/velocity guard (SS-11): remember a hash of
   email+agency locally so an accidental double-submit is caught before it
   reaches the database. The database unique index is the real gate. */
function srvLocalGuard(email, agencyKey) {
  try {
    var key = "studyscore_submitted";
    var arr = JSON.parse(localStorage.getItem(key) || "[]");
    var stamp = email.toLowerCase() + "|" + agencyKey;
    var now = Date.now();
    var duplicate = arr.some(function (e) { return e.k === stamp; });
    var recent = arr.filter(function (e) { return now - e.t < 3600000; }).length;
    return { duplicate: duplicate, velocity: recent >= 3,
      record: function () { arr.push({ k: stamp, t: now }); localStorage.setItem(key, JSON.stringify(arr.slice(-50))); } };
  } catch (e) { return { duplicate: false, velocity: false, record: function () {} }; }
}

function submitSurvey() {
  if (!srvValidateStep1()) { srvShowStep(1); return; }
  if (!srvValidateStep2()) { srvShowStep(2); return; }
  srvShowStep(3);
  var f = srvEl("mainSurveyForm");
  var btn = srvEl("srvBtn");
  if (f.website && f.website.value) { /* honeypot */
    srvShowThanks({ agencyName: srvState.agentName || "your agency", verifiedCount: 0, emailSent: false, sandbox: true });
    return;
  }
  var email = srvEl("srvStudentEmail").value.trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) { srvError("Please enter a valid email address \u2014 it is used only to verify your review.", "srvStudentEmail"); return; }
  if (!srvEl("srvConsentVerify").checked || !srvEl("srvConsentAggregate").checked) { srvError("Please tick both consent boxes: verify me, and include me in aggregates. Verbatim publication is optional and separate."); return; }
  if (!srvEl("srvHonest").checked) { srvError("Please confirm this is your own honest experience."); return; }
  var fileInput = srvEl("srvFile");
  var file = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
  if (file && file.size > 10 * 1024 * 1024) { srvError("Please attach a file under 10 MB.", "srvFile"); return; }
  if (!sb && !SANDBOX) {
    setSrvStatus("err", "The survey system is temporarily offline. Please email " + CONTACT_EMAIL + " and we will record your review manually.");
    return;
  }

  var isUnlisted = srvState.agentId === "UNLISTED";
  var isSeedAgent = !isUnlisted && SEED_AGENT_IDS[srvState.agentId] === true;
  var agencyName = isUnlisted ? srvEl("srvUnlistedName").value.trim() : srvState.agentName;
  var agencyKey = isUnlisted ? ("unlisted:" + agencyName.toLowerCase()) : (srvState.agentSlug || srvState.agentId);
  var guard = srvLocalGuard(email, agencyKey);
  if (guard.duplicate) {
    setSrvStatus("err", "It looks like you have already reviewed this agency with this email. One verified review per student per agency keeps scores honest. If this is wrong, email " + CONTACT_EMAIL + ".");
    return;
  }

  btn.disabled = true;
  setSrvStatus("ok", "Saving your review\u2026");
  trackEvent("submit", { agent_slug: srvState.agentSlug || null });

  var docHash = null, docPath = null, secureUrl = null;
  var chain = Promise.resolve();
  if (file && !SANDBOX) {
    chain = chain
      .then(function () { return hashFileSHA256(file); })
      .then(function (hex) { docHash = hex; return downscaleImage(file); })
      .then(function (blob) {
        var ext = (file.type === "application/pdf") ? "pdf" : "jpg";
        return sb.storage.from(DOC_BUCKET).upload(docHash + "." + ext, blob, { upsert: false, contentType: blob.type || file.type });
      })
      .then(function (res) {
        if (res && res.data && res.data.path) {
          docPath = res.data.path;
          secureUrl = SUPABASE_URL + "/storage/v1/object/" + DOC_BUCKET + "/" + res.data.path;
        }
      })
      .catch(function (e) { console.warn("StudyScore: doc upload skipped (non-fatal)", e); });
  }

  var surveyId = srvUuid();
  var verificationToken = srvUuid();
  var notify = srvEl("srvNotify").checked;
  var wentWell = srvEl("srvWentWell").value.trim() || null;
  var watchOut = srvEl("srvWatchOut").value.trim() || null;

  chain.then(function () {
    var base = {
      id: surveyId,
      student_name: srvEl("srvStudentName").value.trim() || null,
      student_email: email,
      agent_id: (isUnlisted || isSeedAgent) ? null : srvState.agentId,
      unlisted_agent_name: isUnlisted ? agencyName : (isSeedAgent ? (agencyName + (srvEl("srvCity").value.trim() ? " (" + srvEl("srvCity").value.trim() + ")" : "")) : null),
      destination: srvEl("srvDest").value,
      city: srvEl("srvCity").value.trim() || null,
      university: srvEl("srvUni").value.trim() || null,
      fee_transparency: srvState.ratings.fee_transparency || null,
      visa_support: srvState.na.visa_support ? null : srvState.ratings.visa_support,
      post_visa_support: srvState.na.post_admit_support ? null : srvState.ratings.post_admit_support,
      comment: [wentWell, watchOut].filter(Boolean).join("\n\n") || null,
      document_crypto_hash: docHash,
      doc_path: docPath,
      secure_proof_url: secureUrl,
      status: "pending"
    };
    /* Full Sprint 2 payload (needs the migration). New fields are also
       packed into extra_sprint2 so nothing is lost if columns differ. */
    var full = Object.assign({}, base, {
      counselling_quality: srvState.ratings.counselling_quality || null,
      offer_quality: srvState.ratings.offer_quality || null,
      post_admit_support: srvState.na.post_admit_support ? null : srvState.ratings.post_admit_support,
      branch_city: srvEl("srvCity").value.trim() || null,
      intake_year: srvEl("srvIntake").value || null,
      journey_stage: srvState.stage,
      recommend_sibling: srvState.recommend,
      what_went_well: wentWell,
      watch_out_for: watchOut,
      student_whatsapp: srvEl("srvWhatsapp").value.trim() || null,
      notify_on_publish: notify,
      consent_verify: srvEl("srvConsentVerify").checked,
      consent_aggregate: srvEl("srvConsentAggregate").checked,
      consent_verbatim: srvEl("srvConsentVerbatim").checked,
      verification_token: verificationToken,
      moderation_status: "pending",
      velocity_flag: guard.velocity,
      document_verified: false,
      survey_version: 2
    });
    /* Legacy-compatible fallback: if the migration has not run yet, the
       full insert fails on unknown columns. Pack every new field as JSON
       into the existing comment column so the submission is never lost,
       and leave legacy rating columns that no longer map (communication,
       overall_satisfaction) null rather than fabricating them. */
    var packed = {
      sprint2: true, counselling_quality: full.counselling_quality,
      offer_quality: full.offer_quality, post_admit_support: full.post_admit_support,
      branch_city: full.branch_city, intake_year: full.intake_year,
      journey_stage: full.journey_stage, recommend_sibling: full.recommend_sibling,
      what_went_well: wentWell, watch_out_for: watchOut,
      notify_on_publish: notify, verification_token: verificationToken,
      consent_verify: true, consent_aggregate: true,
      consent_verbatim: srvEl("srvConsentVerbatim").checked,
      velocity_flag: guard.velocity
    };
    var legacy = Object.assign({}, base, {
      comment: "[SS2] " + JSON.stringify(packed) + (base.comment ? "\n\n" + base.comment : "")
    });
    if (SANDBOX) return sandboxInsert("surveys", full);
    return sb.from("surveys").insert(full).then(function (res) {
      if (res.error && (res.error.code === "PGRST204" || res.error.code === "42703" || /column|schema cache/i.test(res.error.message || ""))) {
        console.warn("StudyScore: Sprint 2 columns missing; using legacy fallback payload. Run supabase/migrations/20261217_sprint2_survey.sql.");
        return sb.from("surveys").insert(legacy);
      }
      return res;
    });
  }).then(function (res) {
    if (res.error) {
      btn.disabled = false;
      if (res.error.code === "23505") {
        setSrvStatus("err", "This review looks like a duplicate (same email and agency, or the same verification document). Each student can review an agency once. If you believe this is an error, email " + CONTACT_EMAIL + ".");
      } else {
        console.error("StudyScore: survey insert failed", res.error);
        setSrvStatus("err", sbErrText(res.error));
      }
      return null;
    }
    guard.record();
    /* Email verification (SS-10): Supabase Auth magic link. The review
       stays status='pending' and does not count until the database
       trigger in the migration flips it on email confirmation. If Auth
       is not configured yet, the review is still saved and we say so
       honestly instead of claiming an email was sent. */
    if (SANDBOX) return { emailSent: false, sandbox: true };
    if (!sb.auth || !sb.auth.signInWithOtp) return { emailSent: false, sandbox: false };
    return sb.auth.signInWithOtp({
      email: email,
      options: {
        emailRedirectTo: window.location.origin + "/survey?verified=1",
        data: { survey_id: surveyId, verification_token: verificationToken }
      }
    }).then(function (otp) {
      return { emailSent: !otp.error, sandbox: false, otpError: otp.error || null };
    }).catch(function () { return { emailSent: false, sandbox: false }; });
  }).then(function (outcome) {
    if (!outcome) return;
    btn.disabled = false;
    var verifiedCount = 0;
    if (cache.surveys && !isUnlisted && !isSeedAgent) {
      verifiedCount = cache.surveys.filter(function (s) { return s.agent_id === srvState.agentId; }).length;
    }
    cache.ts = 0;
    srvShowThanks({ agencyName: agencyName, verifiedCount: verifiedCount, email: email,
      emailSent: outcome.emailSent, sandbox: outcome.sandbox, notify: notify });
  }).catch(function (err) {
    btn.disabled = false;
    console.error("StudyScore: survey submit crashed", err);
    setSrvStatus("err", "Network error: we could not save your review. Please retry, or email " + CONTACT_EMAIL + ".");
  });
}

var lastVerifyEmail = "";
function srvShowThanks(info) {
  lastVerifyEmail = info.email || lastVerifyEmail;
  var x = info.verifiedCount || 0;
  var copy;
  if (info.sandbox) {
    copy = "Sandbox preview: your review was stored only in this browser, not sent anywhere. On the live site you would now get a verification email.";
  } else if (info.emailSent) {
    copy = "Check your email to verify your review. Once verified, it counts toward " + info.agencyName +
      "\u2019s StudyScore. Early scores publish at 10 verified reviews \u2014 " + info.agencyName +
      " is at " + x + " of 10 verified reviews so far.";
  } else {
    copy = "Your review is saved and pending verification. We could not send the verification email just now, so our team will verify it manually \u2014 it counts only once verified. " +
      info.agencyName + " is at " + x + " of 10 verified reviews so far.";
  }
  srvEl("srvThanksCopy").textContent = copy;
  srvEl("srvThanksProgress").innerHTML = x >= DISPLAY_FLOOR
    ? '<div class="progress-label">' + esc(info.agencyName) + ' has ' + x + ' verified reviews - its ' +
      (x >= 25 ? 'StudyScore' : 'Early score') + ' is published in the directory.</div>'
    : progressHtml(x, false);
  srvEl("srvThanksNotify").textContent = info.notify
    ? "You asked for one email when this score goes live \u2014 we\u2019ll send exactly that, nothing else."
    : "";
  srvShowStep(4);
}

function initSurveyControls() {
  var form = srvEl("mainSurveyForm");
  if (form && !form._clearErr) { form._clearErr = true;
    form.addEventListener("input", srvClearError);
    form.addEventListener("change", srvClearError);
    form.addEventListener("click", function (e) { if (e.target.closest && e.target.closest(".srv-pill,.srv-star,.srv-na")) srvClearError(); });
  }
  var resend = srvEl("srvResend");
  if (resend) resend.addEventListener("click", function () {
    var st = srvEl("srvResendStatus");
    var email = lastVerifyEmail || srvEl("srvStudentEmail").value.trim();
    if (!email) { st.className = "fstatus err"; st.textContent = "Enter your email in step 3 first, then resend."; return; }
    if (SANDBOX || !sb || !sb.auth || !sb.auth.signInWithOtp) {
      st.className = "fstatus err"; st.textContent = "Resend is unavailable right now. Email " + CONTACT_EMAIL + " and we will verify you manually."; return;
    }
    resend.disabled = true;
    sb.auth.signInWithOtp({ email: email, options: { emailRedirectTo: window.location.origin + "/survey?verified=1" } })
      .then(function (r) {
        resend.disabled = false;
        st.className = "fstatus " + (r.error ? "err" : "ok");
        st.textContent = r.error ? "Could not resend just now. Wait a minute and retry, or email " + CONTACT_EMAIL + "."
          : "Fresh verification link sent to " + email + ". Check spam/promotions if it does not arrive in a few minutes.";
      }).catch(function () { resend.disabled = false; st.className = "fstatus err"; st.textContent = "Could not resend. Email " + CONTACT_EMAIL + "."; });
  });
  srvRenderStars();
  srvShowStep(1);
  srvEl("mainSurveyForm").addEventListener("focusin", function () {
    if (!srvState.started) { srvState.started = true; trackEvent("survey_start", {}); }
  });
  var search = srvEl("srvAgentSearch");
  search.addEventListener("input", function () {
    srvState.agentId = ""; srvState.agentSlug = ""; srvState.agentName = "";
    srvEl("srvAgentChosen").textContent = "";
    srvRenderAgentList(search.value);
  });
  search.addEventListener("focus", function () { srvRenderAgentList(search.value); });
  document.addEventListener("click", function (e) {
    if (!e.target.closest || !e.target.closest(".srv-combo")) srvEl("srvAgentList").style.display = "none";
  });
  srvEl("srvAddNewBtn").addEventListener("click", srvSelectUnlisted);
  srvEl("srvStage").querySelectorAll(".srv-pill").forEach(function (b) {
    b.addEventListener("click", function () {
      srvState.stage = b.getAttribute("data-stage");
      srvEl("srvStage").querySelectorAll(".srv-pill").forEach(function (p) {
        p.setAttribute("aria-checked", p === b ? "true" : "false");
      });
      /* Withdrew before visa: visa + post-admit are not applicable. */
      if (srvState.stage === "withdrew") {
        srvState.na.visa_support = true; srvState.ratings.visa_support = 0;
        srvState.na.post_admit_support = true; srvState.ratings.post_admit_support = 0;
      }
      if (srvState.stage === "visa_refused") {
        srvState.na.post_admit_support = true; srvState.ratings.post_admit_support = 0;
      }
      srvRenderStars();
    });
  });
  srvEl("srvRecommend").querySelectorAll(".srv-pill").forEach(function (b) {
    b.addEventListener("click", function () {
      srvState.recommend = b.getAttribute("data-rec");
      srvEl("srvRecommend").querySelectorAll(".srv-pill").forEach(function (p) {
        p.setAttribute("aria-checked", p === b ? "true" : "false");
      });
    });
  });
  srvEl("srvToStep2").addEventListener("click", function () {
    if (!srvValidateStep1()) return;
    trackEvent("step1_complete", { agent_slug: srvState.agentSlug || null });
    srvShowStep(2);
  });
  srvEl("srvBackTo1").addEventListener("click", function () { srvShowStep(1); });
  srvEl("srvToStep3").addEventListener("click", function () {
    if (!srvValidateStep2()) return;
    trackEvent("step2_complete", { agent_slug: srvState.agentSlug || null });
    srvShowStep(3);
    srvEl("srvStudentEmail").focus();
  });
  srvEl("srvBackTo2").addEventListener("click", function () { srvShowStep(2); });
  srvEl("srvShareWa").addEventListener("click", function () {
    trackEvent("share_click", { agent_slug: srvState.agentSlug || null });
  });
}

/* ============ Free Safety Playbook: lead magnet capture ============
   Two mounts (directory + blog articles) share one generator; the directory
   instance carries the canonical ids (leadName, leadWhatsapp, leadDestination,
   leadAgent) and the blog instance suffixes them to keep the DOM valid.
   Inserts into public.leads (see leads_setup.sql; anon INSERT only). */
var LEAD_MAGNET_COPY = "The 2026 Study Abroad Safety Playbook \u2014 10 checks before you pay any agent: hidden charges, private-college traps, and document pitfalls. Free.";
function leadMagnetHeading(agencyName) {
  return "Free Safety Playbook";
}
function leadMagnetHtml(sfx, agencyName) {
  return '<div class="card lm-card">' +
    '<h3>' + esc(leadMagnetHeading(agencyName)) + '</h3>' +
    '<p class="lm-copy">' + LEAD_MAGNET_COPY + '</p>' +
    '<form class="lead-magnet-form lf" data-agency="' + esc(agencyName || "") + '" style="padding:0;border-top:none;" novalidate>' +
      '<div class="hp" aria-hidden="true"><label>Leave this field empty<input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>' +
      '<label for="leadName' + sfx + '">Student full name</label>' +
      '<input type="text" id="leadName' + sfx + '" name="leadName" class="field" required minlength="2" autocomplete="name" placeholder="Your name">' +
      '<label for="leadWhatsapp' + sfx + '">Active WhatsApp number</label>' +
      '<input type="tel" id="leadWhatsapp' + sfx + '" name="leadWhatsapp" class="field" required pattern="[+]?[0-9][0-9 -]{8,14}" autocomplete="tel" placeholder="+91 98765 43210">' +
      '<label for="leadDestination' + sfx + '">Target destination country</label>' +
      '<select id="leadDestination' + sfx + '" name="leadDestination" class="field" required>' +
        '<option value="">Select&hellip;</option><option>Canada</option><option>UK</option><option>Australia</option><option>USA</option><option>Ireland</option><option>Germany</option><option>New Zealand</option><option>France</option><option>Netherlands</option><option>Other</option><option>Not decided yet</option>' +
      '</select>' +
      '<label for="leadAgent' + sfx + '">Current consultant / agency name</label>' +
      '<input type="text" id="leadAgent' + sfx + '" name="leadAgent" class="field" required placeholder="Agency name, or &quot;None yet&quot;">' +
      '<button type="submit" class="btn btn-dark lm-btn">Send me the free playbook</button>' +
      '<div class="fstatus lm-status" role="status"></div>' +
      '<p class="fineprint">Used only to send the report and safety alerts. Never shared with any agency. See our <a href="/privacy">Privacy Policy</a>.</p>' +
    '</form>' +
  '</div>';
}
function submitLeadMagnet(form, sourcePage) {
  var btn = form.querySelector(".lm-btn");
  var st = form.querySelector(".lm-status");
  var setSt = function (kind, msg) { st.className = "fstatus lm-status " + kind; st.textContent = msg; };
  if (form.website && form.website.value) {              /* honeypot */
    setSt("ok", "Thank you. Your request has been recorded.");
    return;
  }
  if (!form.checkValidity()) { form.reportValidity(); return; }
  var name  = form.querySelector('[name="leadName"]').value.trim();
  var wa    = form.querySelector('[name="leadWhatsapp"]').value.trim();
  var dest  = form.querySelector('[name="leadDestination"]').value;
  var agent = form.querySelector('[name="leadAgent"]').value.trim();
  if (name.length < 2 || !dest || !agent || !/^[+]?[0-9][0-9 -]{8,14}$/.test(wa)) {
    setSt("err", "Please fill in all four fields with a valid WhatsApp number.");
    return;
  }
  if (!sb) {
    setSt("err", "This form is temporarily offline. Please email " + CONTACT_EMAIL + " and we will send the playbook manually.");
    return;
  }
  btn.disabled = true;                                    /* prevent request pooling */
  var leadRow = {
    full_name: name,
    whatsapp_number: wa,
    target_destination: dest,
    current_consultant: agent,
    source_page: window.location.pathname || sourcePage   /* snake_case column; live route context for GEO analytics */
  };
  (SANDBOX ? sandboxInsert("leads", leadRow) : sb.from("leads").insert([leadRow])).then(function (res) {
    btn.disabled = false;
    if (res.error) {
      console.error("StudyScore: lead insert failed", res.error);
      setSt("err", sbErrText(res.error));
      return;
    }
    /* Fast-path dispatch: fulfil the promise on-screen, instantly. */
    var card = form.closest ? form.closest(".lm-card") : null;
    var successHtml =
      '<div class="lm-success" role="status">' +
        '<div class="lms-title">Your playbook is ready.</div>' +
        '<p>Your copy of the 2026 Study Abroad Safety Playbook is ready for download.</p>' +
        '<a href="' + PLAYBOOK_URL + '" download="studyscore-playbook-2026.pdf" class="btn btn-dark">&#177245; Download Playbook PDF Instantly</a>' +
      '</div>';
    if (card) {
      card.innerHTML = '<h3>' + esc(leadMagnetHeading(form.getAttribute("data-agency") || "")) + '</h3>' + successHtml;
    } else {
      form.reset();
      setSt("ok", "Your playbook is ready: " + PLAYBOOK_URL);
    }
  }).catch(function (err) {
    btn.disabled = false;
    console.error("StudyScore: lead submit crashed", err);
    setSt("err", "Network error. Please try again, or email " + CONTACT_EMAIL + ".");
  });
}
function initLeadMagnet(container, sfx, sourcePage, agencyName) {
  if (!container) return;
  container.innerHTML = leadMagnetHtml(sfx, agencyName || "");
  var form = container.querySelector(".lead-magnet-form");
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    submitLeadMagnet(form, sourcePage);
  });
}

/* ================== GLOBAL INTEL: programmatic content views ==================
   Data source: public.blogs (status = 'published' only; see blogs_setup.sql).
   Strict null-guards everywhere; on empty datasets or network faults the UI
   falls back to a single validation notice instead of breaking. */
var blogCache = { rows: null, ts: 0 };
var BLOG_FALLBACK = '<article class="card card-hover blog-card"><span class="bmeta">Guide</span><h3>How to check if a study abroad agent is genuine</h3><p>Separate a real consultant from a sales operation, before you pay.</p><a class="view-link" href="/blog-how-to-check-study-abroad-agent-genuine.html">Read the guide</a></article>' +
  '<article class="card card-hover blog-card"><span class="bmeta">Checklist</span><h3>Before you pay: seven questions to ask</h3><p>Pin fees, offers, refunds and support down in writing.</p><a class="view-link" href="/safety-checklist">Use the safety checklist</a></article>' +
  '<article class="card card-hover blog-card"><span class="bmeta">Methodology</span><h3>How StudyScore scores work</h3><p>Five parameters, verification, and the 10-review threshold.</p><a class="view-link" href="/how-it-works">Read the methodology</a></article>';

function fetchBlogs(force) {
  var now = Date.now();
  if (!force && blogCache.rows && (now - blogCache.ts) < CACHE_TTL) {
    return Promise.resolve(blogCache.rows);
  }
  if (!sb) return Promise.resolve(null);
  return sb.from("blogs").select("*")
    .eq("status", "published")
    .order("created_at", { ascending: false })
    .then(function (res) {
      if (res.error || !res.data) return null;
      blogCache = { rows: res.data, ts: Date.now() };
      return res.data;
    })
    .catch(function () { return null; });
}
function blogDate(iso) {
  try { return new Date(iso).toLocaleDateString("en-IN", { year: "numeric", month: "short", day: "numeric" }); }
  catch (e) { return ""; }
}
function blogInline(s) {
  return esc(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener nofollow">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}
function blogParagraphs(txt) {
  var lines = String(txt || "").replace(/\r\n?/g, "\n").split("\n");
  var out = [], para = [], list = null;
  function flushPara() { if (para.length) { out.push("<p>" + para.map(blogInline).join("<br>") + "</p>"); para = []; } }
  function flushList() { if (list) { out.push("<" + list.tag + ">" + list.items.map(function (i) { return "<li>" + blogInline(i) + "</li>"; }).join("") + "</" + list.tag + ">"); list = null; } }
  lines.forEach(function (raw) {
    var line = raw.trim(), m;
    if (!line) { flushPara(); flushList(); return; }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flushPara(); flushList(); var tag = m[1].length <= 2 ? "h2" : "h3"; out.push("<" + tag + ">" + blogInline(m[2].replace(/\s+#+$/, "")) + "</" + tag + ">"); return; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) { flushPara(); flushList(); out.push("<hr>"); return; }
    if ((m = line.match(/^[-*+]\s+(.*)$/))) { flushPara(); if (!list || list.tag !== "ul") { flushList(); list = { tag: "ul", items: [] }; } list.items.push(m[1]); return; }
    if ((m = line.match(/^\d+[.)]\s+(.*)$/))) { flushPara(); if (!list || list.tag !== "ol") { flushList(); list = { tag: "ol", items: [] }; } list.items.push(m[1]); return; }
    if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); flushList(); out.push("<blockquote><p>" + blogInline(m[1]) + "</p></blockquote>"); return; }
    flushList(); para.push(line);
  });
  flushPara(); flushList();
  return out.join("");
}
function blogCard(b) {
  if (!b || !b.slug) return "";
  return '<article class="card card-hover blog-card">' +
    '<span class="bmeta">' + esc(blogDate(b.created_at)) + (b.target_city ? ' &middot; ' + esc(b.target_city) : '') + '</span>' +
    '<h3>' + esc(b.title || "Untitled report") + '</h3>' +
    '<p>' + esc(b.excerpt || "") + '</p>' +
    '<a class="view-link" href="/blog/' + encodeURIComponent(b.slug) + '">Read report &#8594;</a>' +
  '</article>';
}
function blogListSchemaLD(rows) {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "name": "StudyScore Global Intel - City Intelligence Reports",
    "itemListElement": (rows || []).map(function (b, i) {
      return { "@type": "ListItem", "position": i + 1,
               "url": "https://studyscore.in/blog/" + b.slug, "name": b.title || "" };
    })
  };
}
function blogSchemaLD(b) {
  var ld = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    "headline": b.title || "",
    "description": b.excerpt || "",
    "datePublished": b.created_at || "",
    "dateModified": b.updated_at || b.created_at || "",
    "author": { "@type": "Organization", "name": b.author || "StudyScore Audit Network" },
    "publisher": { "@type": "Organization", "name": "StudyScore", "url": "https://studyscore.in" },
    "mainEntityOfPage": "https://studyscore.in/blog/" + (b.slug || "")
  };
  if (b.target_city) {
    ld.contentLocation = {
      "@type": "Place",
      "name": b.target_city,
      "address": { "@type": "PostalAddress", "addressLocality": b.target_city,
                   "addressRegion": b.target_region || "", "addressCountry": "IN" }
    };
  }
  if (b.source_reference_url) {
    ld.citation = { "@type": "CreativeWork", "url": b.source_reference_url,
                    "name": b.source_name || b.source_reference_url };
  }
  return ld;
}
function renderBlogList(cityFilter) {
  var grid = document.getElementById("blogGrid");
  var note = document.getElementById("blogCityNote");
  if (!grid) return;
  grid.setAttribute('aria-busy','true'); grid.innerHTML = skeletonCards();
  if (note) note.innerHTML = cityFilter
    ? '<p style="font-size:var(--type-body);font-weight:600;color:var(--color-text-muted);">Filtered to reports tagged <b>' + esc(cityFilter) + '</b>. <a href="/blog" style="color:var(--color-action);">Clear filter</a></p>'
    : '';
  fetchBlogs(false).then(function (rows) {
    if (!rows || !rows.length) { grid.innerHTML = BLOG_FALLBACK; injectSchema(null); return; }
    var list = rows;
    if (cityFilter) {
      var cf = cityFilter.toLowerCase();
      list = rows.filter(function (b) { return b && b.target_city && b.target_city.toLowerCase() === cf; });
    }
    if (!list.length) { grid.innerHTML = BLOG_FALLBACK; injectSchema(null); return; }
    grid.innerHTML = list.map(blogCard).join("");
    injectSchema(blogListSchemaLD(list));
  });
}
function renderBlogSingle(slug) {
  var wrap = document.getElementById("view-blog-content-wrapper");
  if (!wrap) return;
  wrap.setAttribute('aria-busy','true'); wrap.innerHTML = skeletonArticle();
  if (!sb) { wrap.innerHTML = BLOG_FALLBACK; injectSchema(null); return; }
  sb.from("blogs").select("*")
    .eq("slug", slug)
    .eq("status", "published")
    .single()
    .then(function (res) {
      var b = (res && !res.error) ? res.data : null;
      if (!b) { wrap.innerHTML = BLOG_FALLBACK; document.title = "Report | StudyScore"; injectSchema(null); return; }
      var srcHost = "";
      if (b.source_reference_url) {
        try { srcHost = new URL(b.source_reference_url).hostname.replace(/^www\./, ""); } catch (e) { srcHost = ""; }
      }
      wrap.innerHTML =
        '<span class="kicker">' + esc(blogDate(b.created_at)) + ' &middot; Global Intel</span>' +
        '<h1>' + esc(b.title || "Untitled report") + '</h1>' +
        '<div class="apills">' +
          (b.target_city ? '<span class="chip chip-gold">' + esc(b.target_city) + '</span>' : '') +
          (b.target_region ? '<span class="chip">' + esc(b.target_region) + '</span>' : '') +
        '</div>' +
        '<div class="abyline">By ' + esc(b.author || "StudyScore Audit Network") + '</div>' +
        (b.source_reference_url
          ? '<a class="src-badge" href="' + esc(b.source_reference_url) + '" target="_blank" rel="noopener nofollow">Source: ' + esc(b.source_name || srcHost || "attribution") + ' &#8599;</a>'
          : '') +
        '<div class="abody">' + blogParagraphs(b.content) + '</div>' +
        '<div id="lmDockBlog"></div>' +
        '<div class="cta-sticky">' +
          '<p>Processing an application from ' + esc(b.target_city || "your city") + '? Protect your parents\' hard-earned money. Check the verified independent tracking statistics of local consultancies in our student network directory right now.</p>' +
          '<a href="/agents" class="btn btn-dark btn-sm">Open the Agent Directory &#8594;</a>' +
        '</div>';
      initLeadMagnet(document.getElementById("lmDockBlog"), "_b", "blog:" + (b.slug || slug));
      document.title = (b.title || "Report") + " | Global Intel | StudyScore";
      injectSchema(blogSchemaLD(b));
    })
    .catch(function () { wrap.innerHTML = BLOG_FALLBACK; injectSchema(null); });
}

/* Slug sanitiser: isolates a clean route parameter - decodes, trims,
   strips trailing slashes/spaces and any stray query/hash fragments -
   so a malformed URL can never feed a dirty key into a template. */
function cleanSlug(raw) {
  var t = String(raw == null ? "" : raw);
  try { t = decodeURIComponent(t); } catch (e) { /* keep raw on bad encoding */ }
  t = t.split("?")[0].split("#")[0];
  t = t.replace(/\/+$/, "").replace(/\s+/g, " ").trim();
  return t;
}

function updateNavActive(section) {
  var links = document.querySelectorAll(".nav-links .nl");
  for (var i = 0; i < links.length; i++) {
    var href = links[i].getAttribute("href") || "";
    var seg = href.replace(/^\//, "").split("/")[0];
    links[i].classList.toggle("active", section !== "" && seg === section);
  }
}

/* -------- B2B events ledger: pipe delegate interest to backend -------- */
function reserveEventSeat(eventName) {
  var row = { event_name: eventName, source_page: window.location.pathname || "/events" };
  var done = function (ok) {
    showModal(ok ? "Delegate Interest Recorded" : "Ledger Unavailable",
      ok ? 'Your interest in "' + eventName + '" has been recorded in the events ledger. Ticket booking opens in the next platform phase; confirmed dates and pricing will be published once verified with the organiser.'
         : "We could not record your interest right now. Please email " + CONTACT_EMAIL + " and we will note it manually.");
  };
  if (SANDBOX) { sandboxInsert("event_interest", row); done(true); return; }
  if (!sb) { done(false); return; }
  sb.from("event_interest").insert(row)
    .then(function (res) { done(!res.error); })
    .catch(function () { done(false); });
}


/* ===== Excellence Phase 3: skeletons, modal focus, form errors ===== */
function skeletonCards() {
  var card = '<div class="skeleton-card"><i></i><i></i><i></i></div>';
  return '<div class="skeleton-grid" role="status" aria-label="Loading"><span class="sr-only">Loading</span>' +
    card + card + card + card + card + card + '</div>';
}
function skeletonProfile() {
  return '<div class="skeleton-profile" role="status" aria-label="Loading profile"><span class="sr-only">Loading profile</span>' +
    '<div class="skeleton-card skeleton-hero"><i></i><i></i><i></i></div>' +
    '<div class="skeleton-grid"><div class="skeleton-card"><i></i><i></i></div>' +
    '<div class="skeleton-card"><i></i><i></i></div><div class="skeleton-card"><i></i><i></i></div></div></div>';
}
function skeletonArticle() {
  return '<div class="skeleton-article" role="status" aria-label="Loading report"><span class="sr-only">Loading report</span>' +
    '<i class="sk-title"></i><i></i><i></i><i></i><i></i><i></i></div>';
}
var modalReturnFocus = null;
function modalFocusables(ov) {
  return Array.prototype.slice.call(ov.querySelectorAll(
    'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
  )).filter(function (el) { return el.offsetParent !== null || el === document.activeElement; });
}
function openModalEl(id) {
  var ov = document.getElementById(id);
  if (!ov) return;
  modalReturnFocus = document.activeElement;
  ov.classList.add("open");
  document.body.classList.add("modal-open");
  var items = modalFocusables(ov);
  var first = ov.querySelector("input:not([type=hidden]):not([name=website]),select,textarea") || items[0];
  if (first) first.focus();
}
function closeModalEl(id) {
  var ov = document.getElementById(id);
  if (ov) ov.classList.remove("open");
  if (!document.querySelector(".modal-ov.open")) document.body.classList.remove("modal-open");
  if (modalReturnFocus && document.contains(modalReturnFocus)) modalReturnFocus.focus();
  modalReturnFocus = null;
}
document.addEventListener("keydown", function (e) {
  var ov = document.querySelector(".modal-ov.open");
  if (!ov) return;
  if (e.key === "Escape") {
    e.preventDefault();
    if (ov.id === "claimOv") closeClaimModal();
    else if (ov.id === "addOv") closeAddAgencyModal();
    else if (ov.id === "guardianOv") closeGuardianOverlay();
    else closeModal();
    return;
  }
  if (e.key !== "Tab") return;
  var items = modalFocusables(ov);
  if (!items.length) { e.preventDefault(); return; }
  var first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
/* Link every form status to its fields; mark invalid fields accessibly. */
function enhanceFormA11y(scope) {
  (scope || document).querySelectorAll("form").forEach(function (form) {
    var status = form.querySelector(".fstatus");
    if (status && !status.id) status.id = "status-" + Math.random().toString(36).slice(2, 9);
    form.querySelectorAll("input,select,textarea").forEach(function (field) {
      /* Status regions use role=alert/status; do not attach to every field. */
      if (field.required) field.setAttribute("aria-required", "true");
    });
  });
}
document.addEventListener("invalid", function (e) {
  if (e.target && e.target.setAttribute && e.target.dataset && e.target.dataset.touched) e.target.setAttribute("aria-invalid", "true");
}, true);
document.addEventListener("change", function (e) { if (e.target && e.target.dataset) e.target.dataset.touched = "1"; }, true);
document.addEventListener("input", function (e) {
  if (e.target && e.target.removeAttribute) e.target.removeAttribute("aria-invalid");
}, true);
document.addEventListener("DOMContentLoaded", function () {
  enhanceFormA11y(document);
  var skip = document.querySelector(".skip-link");
  if (skip) skip.addEventListener("click", function (e) {
    e.preventDefault();
    var main = document.querySelector(".route-view.active");
    if (main) { main.focus(); main.scrollIntoView(); }
  });
  /* Profile/lead/checklist markup is rendered later; enhance on insertion. */
  if (window.MutationObserver) {
    var pending = false;
    new MutationObserver(function () {
      if (pending) return; pending = true;
      setTimeout(function () { pending = false; enhanceFormA11y(document); }, 50);
    }).observe(document.body, { childList: true, subtree: true });
  }
});

/* ------------------------------ Router ------------------------------ */
function activate(id) {
  /* Query the DOM, never a hand-maintained list: a stale list left
     Sprint 3 views (methodology/about/for-agents/faq/independence/
     safety/city) stacked under the previous view, so links appeared
     broken. Every <main> carries .route-view. */
  var target = document.getElementById(id);
  if (!target || !target.classList.contains("route-view")) {
    target = document.getElementById("view-home");
  }
  document.querySelectorAll(".route-view").forEach(function (el) {
    el.classList.toggle("active", el === target);
  });
}
function closeAllModals() {
  document.querySelectorAll(".modal-ov.open").forEach(function (el) {
    el.classList.remove("open");
  });
  document.body.classList.remove("modal-open");
  modalReturnFocus = null;
}
/* ---------------- Clean-URL routing (Sprint 3, SS-13) ----------------
   GitHub Pages serves 404.html (a copy of this file) for clean paths,
   so history routing works without a server. Old hash links
   (#/agents, /?verified=1#/survey, #about) are rewritten in place to
   clean paths, preserving query parameters such as ?verified=1. */
var ROUTE_META = {
  "": ["StudyScore - Independent Rating Registry for Study Abroad Agents | Trust Before You Sign",
       "Independent rating registry for study abroad agents. Verified anonymous reviews. Trust before you sign.", "/"],
  "agents": ["Study Abroad Agents in India - Verified Student Reviews | StudyScore",
       "Check study abroad agents in India before you sign. Verified anonymous student reviews, no paid placements. Early scores publish at 10 verified reviews.", "/agents"],
  "survey": ["Rate Your Study Abroad Agent - Anonymous, 3 Minutes | StudyScore",
       "Rate your study abroad agent anonymously in 3 minutes. You rate first; email only at the end to verify. Help future students check before they sign.", "/survey"],
  "how-it-works": ["How StudyScore Works - Methodology | StudyScore",
       "How a StudyScore is produced: five weighted parameters, email verification, Early scores at 10 verified reviews, full scores at 25+.", "/how-it-works"],
  "about": ["About StudyScore - Why We Exist | StudyScore",
       "StudyScore was founded to give Indian families independent data on study abroad agents. What we will never do: sell rankings or student data.", "/about"],
  "for-agents": ["For Agents - Claim Your Free Profile | StudyScore",
       "Claim the file before the evidence does. Claiming is free during launch. Agents pay for tools, never for scores, rankings, or review removal.", "/for-agents"],
  "faq": ["FAQ - Anonymous Reviews, Scores and Independence | StudyScore",
       "Is it really anonymous? Why no score yet? Can agents pay for a better score? Answers for students, parents, and agents.", "/faq"],
  "trust": ["Trust and Integrity - How StudyScore Protects the Score | StudyScore",
       "Verification, anti-gaming guards, disputes, grievance route, independence rules, thresholds and weights. How StudyScore protects every score.", "/trust"],
  "independence": ["Independence Policy - What Money Can't Buy | StudyScore",
       "How StudyScore makes money and what money can't buy. Agents pay for tools, never for scores. Student data is never sold.", "/independence"],
  "safety-checklist": ["Free Safety Checklist - Before You Sign With an Agent | StudyScore",
       "Tick each item you have personally verified before signing or paying any fee. Free, ungated checklist and playbook.", "/safety-checklist"],
  "privacy": ["Privacy Policy | StudyScore", "What StudyScore collects, why, and how reviewer identity is protected.", "/privacy"],
  "terms": ["Terms of Use | StudyScore", "Terms for using StudyScore, provisional profiles, scores, and survey submissions.", "/terms"],
  "blog": ["Global Intel - City Intelligence Reports | StudyScore", "Regional updates and industry news for students and families evaluating study abroad consultancies.", "/blog"],
  "events": ["Global Immigration & Education Events | StudyScore", "Education and immigration events ledger.", "/events"]
};
function setMeta(title, desc, path) {
  document.title = title;
  var url = "https://studyscore.in" + path;
  function set(sel, attr, val) { var el = document.querySelector(sel); if (el) el.setAttribute(attr, val); }
  set('meta[name="description"]', "content", desc);
  set('link[rel="canonical"]', "href", url);
  set('meta[property="og:title"]', "content", title);
  set('meta[property="og:description"]', "content", desc);
  set('meta[property="og:url"]', "content", url);
  set('meta[name="twitter:title"]', "content", title);
  set('meta[name="twitter:description"]', "content", desc);
}
function routeMeta(key) { var m = ROUTE_META[key] || ROUTE_META[""]; setMeta(m[0], m[1], m[2]); }

function parseQuery(qs) {
  var query = {};
  (qs || "").replace(/^\?/, "").split("&").forEach(function (pair) {
    if (!pair) return;
    var kv = pair.split("=");
    if (kv[0]) { try { query[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || ""); } catch (e) { query[kv[0]] = kv[1] || ""; } }
  });
  return query;
}
/* Rewrite legacy hash URLs to clean paths. Returns true if it rewrote. */
function normaliseLegacyHash() {
  var hash = location.hash || "";
  if (!hash || hash === "#") return false;
  var target = null;
  if (hash.indexOf("#/") === 0) {
    target = hash.slice(1);                       /* #/agents?x -> /agents?x */
  } else if (["#how-it-works", "#for-agents", "#about"].indexOf(hash) !== -1) {
    target = "/" + hash.slice(1);
  }
  if (!target) return false;                      /* plain in-page anchor */
  var tPath = target, tQuery = "";
  var qi = target.indexOf("?");
  if (qi !== -1) { tPath = target.slice(0, qi); tQuery = target.slice(qi + 1); }
  /* Merge existing search (e.g. ?verified=1) with hash query params. */
  var merged = parseQuery(location.search);
  var hq = parseQuery(tQuery);
  Object.keys(hq).forEach(function (k) { merged[k] = hq[k]; });
  var qs = Object.keys(merged).map(function (k) {
    return encodeURIComponent(k) + "=" + encodeURIComponent(merged[k]);
  }).join("&");
  history.replaceState(null, "", tPath + (qs ? "?" + qs : ""));
  return true;
}
function navigate(path) {
  if (path !== location.pathname + location.search) history.pushState(null, "", path);
  router();
}
function cityLabel(slug, rawCity) {
  var s = String(slug || "").trim().toLowerCase();
  if (s === "national") return "India-wide";
  var raw = String(rawCity == null ? "" : rawCity).trim();
  if (raw && raw.toLowerCase() !== "null" && raw.toLowerCase() !== "undefined") return raw;
  if (!s || s === "other") return "India";
  return s.replace(/-/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); });
}
function renderCity(citySlug) {
  var grid = document.getElementById("cityGrid");
  grid.setAttribute('aria-busy','true'); grid.innerHTML = skeletonCards();
  loadData(false).then(function (data) {
    var list = dedupeAgents(data.agents).filter(function (a) { return a.city_slug === citySlug; });
    var city = cityLabel(citySlug, list.length ? list[0].city : "");
    var national = String(citySlug || "").toLowerCase() === "national";
    document.getElementById("cityTitle").textContent = national
      ? "National study abroad agents in India" : "Study abroad agents in " + city;
    setMeta((national ? "National Study Abroad Agents in India" : "Study Abroad Agents in " + city) + " - Verified Student Reviews | StudyScore",
      "Check " + (national ? "national study abroad agents in India" : "study abroad agents in " + city) + " before you sign. Verified anonymous student reviews, no paid placements. Early scores publish at 10 verified reviews.",
      "/agents/" + citySlug);
    var scores = computeScores(data.surveys);
    document.getElementById("cityCount").textContent = list.length +
      (national ? (list.length === 1 ? " national agent listed" : " national agents listed")
                : (list.length === 1 ? " agent listed in " : " agents listed in ") + city) +
      " \u00b7 Early scores publish at " + DISPLAY_FLOOR + " verified reviews per agent";
    grid.innerHTML = list.length
      ? list.map(function (a) { return agentCard(a, scores, 0, data.demo); }).join("")
      : '<div class="dir-empty">No agencies listed ' + (national ? 'nationally' : 'in ' + esc(city)) + ' yet. <a href="/agents">Browse the full directory</a> or <a href="/survey">rate your agent</a>. Run an agency here? <a href="#" onclick="openAddAgencyModal();return false;">Add your agency</a>.</div>';
    injectSchema(directorySchemaLD(list));
  });
}
function router() {
  closeAllModals();
  normaliseLegacyHash();
  var query = parseQuery(location.search);
  var parts = location.pathname.split("/").filter(function (p) { return p.length; })
    .map(function (p) { try { return decodeURIComponent(p); } catch (e) { return p; } });

  if (parts[0] === "agents" && parts.length === 3 && parts[1] !== "city") {
    activate("view-profile");
    profileDestFilter = "";
    renderProfile(parts[1], parts[2]);
  } else if (parts[0] === "agents" && parts.length === 2) {
    activate("view-city");
    renderCity(parts[1]);
  } else if (parts[0] === "agents" && parts[1] === "city" && parts[2]) {
    history.replaceState(null, "", "/agents/" + parts[2]);
    activate("view-city");
    renderCity(parts[2]);
  } else if (parts[0] === "agents") {
    activate("view-agents");
    document.getElementById("dirSearch").value = query.q || "";
    var ds0 = document.getElementById("dirSort"); if (ds0) ds0.value = query.sort || "closest";
    dirPendingFilters = { dest: query.dest || "", city: query.city || "" };
    renderDirectory();
    loadData(false).then(function (data) { injectSchema(directorySchemaLD(data.agents)); });
    routeMeta("agents");
  } else if (parts[0] === "survey" || parts[0] === "rate") {
    if (parts[0] === "rate") {
      history.replaceState(null, "", "/survey" + location.search);
    }
    activate("view-survey");
    initSurveyView(query.agent || "");
    routeMeta("survey");
    injectSchema(null);
  } else if (parts[0] === "how-it-works" || parts[0] === "methodology") {
    activate("view-methodology"); routeMeta("how-it-works"); injectSchema(null);
  } else if (parts[0] === "about") {
    activate("view-about"); routeMeta("about"); injectSchema(null);
  } else if (parts[0] === "for-agents") {
    activate("view-for-agents"); routeMeta("for-agents"); injectSchema(null);
  } else if (parts[0] === "faq") {
    activate("view-faq"); routeMeta("faq"); injectSchema(null);
  } else if (parts[0] === "trust") {
    activate("view-trust"); routeMeta("trust"); injectSchema(null);
  } else if (parts[0] === "independence") {
    activate("view-independence"); routeMeta("independence"); injectSchema(null);
  } else if (parts[0] === "safety-checklist") {
    activate("view-safety"); routeMeta("safety-checklist"); injectSchema(null);
    var mount = document.getElementById("safetyChecklistMount");
    if (mount && !mount.innerHTML) { mount.innerHTML = checklistHtml(); initChecklists(mount); }
  } else if (parts[0] === "blog" && parts.length >= 2) {
    activate("view-blog-single");
    var blogSlug = cleanSlug(parts[1]);
    if (blogSlug) { renderBlogSingle(blogSlug); }
    else {
      var bw = document.getElementById("view-blog-content-wrapper");
      if (bw) bw.innerHTML = BLOG_FALLBACK;
    }
  } else if (parts[0] === "blog") {
    activate("view-blog-list");
    renderBlogList(query.city || "");
    routeMeta("blog");
  } else if (parts[0] === "events") {
    activate("view-events");
    routeMeta("events");
    injectSchema(null);
  } else if (parts[0] === "privacy") {
    activate("view-privacy"); routeMeta("privacy"); injectSchema(null);
  } else if (parts[0] === "terms") {
    activate("view-terms"); routeMeta("terms"); injectSchema(null);
  } else if (parts.length === 0) {
    activate("view-home");
    routeMeta("");
    injectSchema(null);
    if (location.hash && location.hash.indexOf("#/") !== 0) {
      var el = document.getElementById(location.hash.slice(1));
      if (el) { el.scrollIntoView(); updateNavActive(""); return; }
    }
  } else {
    activate("view-not-found");
    setMeta("Page not found | StudyScore", "That page does not exist. Check an agent or rate your agent on StudyScore.", location.pathname);
    injectSchema(null);
  }
  updateNavActive(parts.length ? parts[0] : "");
  window.scrollTo(0, 0);
}
document.addEventListener("DOMContentLoaded", function () {
  var burger = document.getElementById("navBurger");
  var navLinks = document.getElementById("navLinks");
  if (burger && navLinks) {
    burger.addEventListener("click", function () {
      var open = navLinks.classList.toggle("open");
      burger.setAttribute("aria-expanded", open ? "true" : "false");
      burger.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    });
    navLinks.addEventListener("click", function (e) {
      if (e.target.closest && e.target.closest("a")) {
        navLinks.classList.remove("open");
        burger.setAttribute("aria-expanded", "false");
        burger.setAttribute("aria-label", "Open menu");
      }
    });
  }
  var heroForm = document.getElementById("heroSearchForm");
  if (heroForm) {
    heroForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var q = (document.getElementById("heroSearch").value || "").trim();
      navigate("/agents" + (q ? ("?q=" + encodeURIComponent(q)) : ""));
    });
  }

  /* ---- Approved design: city board, checklist, notify ---- */
  loadData(false).then(function (data) {
    var agents = dedupeAgents(data.agents || []);
    var byCity = {}, agentCity = {}, agentReviews = {};
    agents.forEach(function (a) {
      var slug = a.city_slug || "other", name = cityLabel(slug, a.city);
      if (!byCity[slug]) byCity[slug] = { name: name, slug: slug, n: 0, reviews: 0, closest: 0 };
      byCity[slug].n += 1; agentCity[a.id] = slug;
    });
    (data.surveys || []).forEach(function (s) {
      agentReviews[s.agent_id] = (agentReviews[s.agent_id] || 0) + 1;
      var c = agentCity[s.agent_id];
      if (c && byCity[c]) byCity[c].reviews += 1;
    });
    agents.forEach(function (a) {
      var c = byCity[a.city_slug || "other"];
      if (c) c.closest = Math.max(c.closest, agentReviews[a.id] || 0);
    });
    var cities = Object.keys(byCity).map(function (k) { return byCity[k]; })
      .sort(function (a, b) { return (b.closest - a.closest) || (b.reviews - a.reviews) || ((a.slug === 'national') - (b.slug === 'national')) || (b.n - a.n); });
    var board = document.getElementById("cityBoard");
    if (board) {
      var cityRow = function (c) {
        return '<a class="city-row" href="/agents/' + esc(c.slug) + '"><span><b>' + esc(c.name) + '</b><br><span class="cr-meta">' +
          c.n + (c.n === 1 ? ' agent' : ' agents') + ' listed &middot; ' + c.reviews + ' verified reviews</span></span>' +
          '<span class="cr-meta">' + (c.closest >= 10 ? 'First Early score published' : c.closest > 0 ? 'Closest agent ' + c.closest + ' of 10' : 'Threshold open \u2014 first to 10 publishes') + '</span>' +
          tickRow(Math.min(c.closest, 10)) + '<span class="cr-go">View agents &#8594;</span></a>';
      };
      var realCities = cities.filter(function (c) { return c.slug !== "national" && c.slug !== "other"; });
      var indiaWide = cities.filter(function (c) { return c.slug === "national" || c.slug === "other"; });
      var topCities = realCities.slice(0, 6), restCities = realCities.slice(6);
      board.removeAttribute("aria-busy"); board.innerHTML = realCities.length
        ? '<div class="city-rows">' + topCities.map(cityRow).join("") + '</div>' +
          (restCities.length ? '<details class="city-more" id="cityMore"><summary id="cityMoreSummary">Show all ' + realCities.length + ' cities</summary><div class="city-rows">' + restCities.map(cityRow).join("") + '</div></details>' : '') +
          (indiaWide.length ? '<p class="cr-meta" style="margin:16px 0 8px;">India-wide agencies</p><div class="city-rows">' + indiaWide.map(cityRow).join("") + '</div>' : '')
        : '<p class="loading">Cities will appear here as agents are listed.</p>';
    }
    var cc = document.getElementById("counterCities");
    if (cc) cc.textContent = String(realCities.length);
    var cm = document.getElementById("cityMore");
    if (cm) cm.addEventListener("toggle", function () {
      var s = document.getElementById("cityMoreSummary");
      if (s) s.textContent = cm.open ? "Show fewer cities" : "Show all " + realCities.length + " cities";
    });
    var scoreList = document.getElementById("scoreList");
    if (scoreList) {
      scoreList.removeAttribute("aria-busy"); scoreList.innerHTML = cities.slice(0, 4).map(function (c) {
        return '<li><b>' + esc(c.name) + '</b><span>' + c.n + ' agents listed<br>' + (c.closest > 0 ? 'Closest agent: ' + c.closest + ' of 10 verified reviews' : 'Threshold open \u2014 first to 10 publishes') + '</span></li>';
      }).join("");
      var note = document.getElementById("scoreNote");
      var top = cities[0];
      if (note && top) note.textContent = top.closest > 0
        ? top.name + " is closest to a first Early score. Your verified review could help publish it."
        : "Reviews are being collected now. A rating publishes only at 10 verified reviews. Until then the file says not yet rated.";
    }
  }).catch(function () {
    var board = document.getElementById("cityBoard");
    if (board) { board.removeAttribute("aria-busy"); board.innerHTML = '<p class="loading">The registry could not load just now. <a href="/agents">Browse all agents</a> or refresh this page.</p>'; }
    var sl = document.getElementById("scoreList");
    if (sl) { sl.removeAttribute("aria-busy"); sl.innerHTML = '<li><b>Registry</b><span><a href="/agents">Browse all agents</a></span></li>'; }
  });
  var homeChk = document.getElementById("homeChecklistMount");
  if (homeChk) { homeChk.innerHTML = checklistHtml(); initChecklists(homeChk); }
  var notifyForm = document.getElementById("notifyForm");
  if (notifyForm) notifyForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var agent = document.getElementById("notifyAgent").value.trim();
    var contact = document.getElementById("notifyContact").value.trim();
    var st = document.getElementById("notifyStatus");
    var setSt = function (kind, msg) { st.className = "fstatus " + kind; st.textContent = msg; };
    if (!agent || !contact) { setSt("err", "Please add the agent name and your WhatsApp number or email."); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) && !/^[+]?[0-9][0-9 -]{8,14}$/.test(contact)) {
      setSt("err", "Please enter a valid WhatsApp number or email."); return;
    }
    var staged = function () {
      setSt("ok", "Notify-me opens with the first scores. Email " + CONTACT_EMAIL + " with \"" + agent + "\" and we will add you manually - nothing has been stored yet.");
    };
    if (!sb || SANDBOX) { staged(); return; }
    /* score_notifications migration ships with this design; until it is
       applied live the insert fails and we stage honestly. */
    sb.from("score_notifications").insert([{ agent_name: agent, contact: contact, source_page: "/" }])
      .then(function (res) {
        if (res.error) { staged(); return; }
        setSt("ok", "Done. You will be first to know when " + agent + "'s score publishes.");
        notifyForm.reset();
      }).catch(staged);
  });
  loadData(false).then(function (data) {
    var a = document.getElementById("counterAgents");
    if (a) a.textContent = String(dedupeAgents(data.agents || []).length);
  }).catch(function () { /* counter keeps honest zero/seed defaults */ });
  initDirectoryControls();
  initLeadMagnet(document.getElementById("lmDock"), "", "directory");
  initSurveyControls();
  document.getElementById("mainSurveyForm").addEventListener("submit", function (e) {
    e.preventDefault();
    submitSurvey();
  });
  document.getElementById("modalOv").addEventListener("click", function (e) {
    if (e.target === this) closeModal();
  });
  document.getElementById("claimOv").addEventListener("click", function (e) {
    if (e.target === this) closeClaimModal();
  });
  document.getElementById("guardianOv").addEventListener("click", function (e) {
    if (e.target === this) closeGuardianOverlay();
  });
  document.getElementById("claimForm").addEventListener("submit", function (e) {
    e.preventDefault();
    submitClaim();
  });
  document.getElementById("clEmail").addEventListener("input", function () {
    document.getElementById("clEmailWarn").style.display = FREE_MAIL_RX.test(this.value) ? "block" : "none";
  });
  document.getElementById("clToStep2").addEventListener("click", function () {
    if (!claimValidateStep1()) return;
    claimSaveDraft(); claimShowStep(2);
  });
  document.getElementById("clBack").addEventListener("click", function () { claimSaveDraft(); claimShowStep(1); });
  document.getElementById("claimForm").addEventListener("input", claimSaveDraft);
  document.getElementById("addOv").addEventListener("click", function (e) {
    if (e.target === this) closeAddAgencyModal();
  });
  document.getElementById("addForm").addEventListener("submit", function (e) {
    e.preventDefault();
    submitAddAgency();
  });
  router();
});
window.addEventListener("popstate", router);
window.addEventListener("hashchange", router);   /* legacy hash links */
/* Intercept internal clean-path links for SPA navigation. Files
   (.pdf/.html) and external links keep default behaviour. */
document.addEventListener("click", function (e) {
  var a = e.target.closest ? e.target.closest("a") : null;
  if (!a) return;
  var href = a.getAttribute("href") || "";
  if (href.charAt(0) !== "/" || href.indexOf("//") === 0) return;
  if (/\.(pdf|html|xml|txt|png|jpg)$/i.test(href.split("?")[0])) return;
  if (a.target === "_blank" || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  navigate(href);
});
